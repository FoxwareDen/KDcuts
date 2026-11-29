import { neon } from "@neondatabase/serverless";
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const applyChanges = process.argv.includes("--apply");
const usersOnly = process.argv.includes("--users-only");
const neonUrl = process.env.NEON_DATABASE_URL;
const projectId =
  process.env.FIREBASE_PROJECT_ID ?? process.env.VITE_FIREBASE_PROJECT_ID;

if (!neonUrl) {
  throw new Error("NEON_DATABASE_URL must be set to a Neon PostgreSQL connection string.");
}

if (!projectId) {
  throw new Error("FIREBASE_PROJECT_ID or VITE_FIREBASE_PROJECT_ID must be set.");
}

const sql = neon(neonUrl);
initializeApp({
  credential: applicationDefault(),
  projectId,
});
const firestore = getFirestore();
const firebaseAuth = getAuth();

const sources = [
  {
    table: "bookings",
    collection: "bookings",
    fetch: () => sql`SELECT * FROM public.bookings`,
  },
  {
    table: "booking_data",
    collection: "bookings_clients",
    fetch: () => sql`SELECT * FROM public.booking_data`,
  },
  {
    table: "services",
    collection: "services",
    fetch: () => sql`SELECT * FROM public.services`,
  },
  {
    table: "calendar",
    collection: "calendar",
    fetch: () => sql`SELECT * FROM public.calendar`,
  },
  {
    table: "config",
    collection: "config",
    fetch: () => sql`SELECT * FROM public.config`,
  },
];

function getField(row, camelCase, snakeCase) {
  return row[camelCase] ?? row[snakeCase];
}

function asDate(value) {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date in Neon Auth user record.`);
  }
  return date;
}

async function loadNeonUsers() {
  try {
    const [users, accounts] = await Promise.all([
      sql`SELECT * FROM neon_auth."user"`,
      sql`SELECT "userId", "providerId", "accountId" FROM neon_auth.account`,
    ]);

    const accountsByUserId = new Map();
    for (const account of accounts) {
      const userId = getField(account, "userId", "user_id");
      const providerId = getField(account, "providerId", "provider_id");
      const accountId = getField(account, "accountId", "account_id");
      if (!userId || !providerId || !accountId) {
        throw new Error("A Neon Auth account is missing its user or provider ID.");
      }

      if (!accountsByUserId.has(String(userId))) {
        accountsByUserId.set(String(userId), []);
      }
      accountsByUserId.get(String(userId)).push({
        providerId: String(providerId),
        accountId: String(accountId),
      });
    }

    return users.map((row) => {
      const uid = String(row.id ?? "");
      const email = String(row.email ?? "").trim();
      if (!uid || uid.length > 128 || uid.includes("/") || !email) {
        throw new Error("A Neon Auth user has a missing or invalid ID or email.");
      }

      const providerData = [];
      for (const account of accountsByUserId.get(uid) ?? []) {
        if (account.providerId === "credential" || account.providerId === "email") {
          continue;
        }
        if (account.providerId !== "google" && account.providerId !== "google.com") {
          throw new Error(
            `Unsupported Neon Auth provider "${account.providerId}" for user ${uid}.`
          );
        }
        providerData.push({
          uid: account.accountId,
          providerId: "google.com",
          email,
          displayName: row.name ?? undefined,
          photoURL: row.image ?? undefined,
        });
      }

      const createdAt = asDate(getField(row, "createdAt", "created_at"));
      const role = row.role == null ? undefined : String(row.role);
      const banned = Boolean(row.banned ?? row.disabled ?? false);

      return {
        uid,
        email,
        displayName: row.name == null ? undefined : String(row.name),
        emailVerified: Boolean(getField(row, "emailVerified", "email_verified")),
        photoURL: row.image == null ? undefined : String(row.image),
        disabled: banned,
        providerData,
        createdAt,
        role,
      };
    });
  } catch (error) {
    throw new Error(
      'Failed to read Neon Auth users. Expected Managed Better Auth tables neon_auth."user" and neon_auth.account.',
      { cause: error }
    );
  }
}

async function findExistingFirebaseUsers(users) {
  const existingByNeonUid = new Map();
  const userIdMap = new Map(users.map((user) => [user.uid, user.uid]));

  for (let offset = 0; offset < users.length; offset += 50) {
    const batch = users.slice(offset, offset + 50);
    const identifiers = batch.flatMap((user) => [
      { uid: user.uid },
      { email: user.email },
    ]);
    const result = await firebaseAuth.getUsers(identifiers);
    const existingByUid = new Map(result.users.map((user) => [user.uid, user]));
    const existingByEmail = new Map(
      result.users
        .filter((user) => user.email)
        .map((user) => [user.email.toLowerCase(), user])
    );

    for (const source of batch) {
      const existingUid = existingByUid.get(source.uid);
      if (existingUid && existingUid.email?.toLowerCase() !== source.email.toLowerCase()) {
        throw new Error(
          `Firebase already has a different email for Neon user ID ${source.uid}; resolve this account conflict before importing users.`
        );
      }

      const existingEmail = existingByEmail.get(source.email.toLowerCase());
      const existing = existingUid ?? existingEmail;
      if (existing) {
        existingByNeonUid.set(source.uid, existing);
        userIdMap.set(source.uid, existing.uid);
      }
    }
  }

  return { existingByNeonUid, userIdMap };
}

async function migrateUsers() {
  const users = await loadNeonUsers();
  const emails = new Set();
  for (const user of users) {
    const normalizedEmail = user.email.toLowerCase();
    if (emails.has(normalizedEmail)) {
      throw new Error(`Neon Auth contains duplicate email addresses; refusing to import users.`);
    }
    emails.add(normalizedEmail);
  }

  const { existingByNeonUid, userIdMap } = await findExistingFirebaseUsers(users);
  const usersToImport = users.filter((user) => !existingByNeonUid.has(user.uid));
  const googleUsers = users.filter((user) => user.providerData.length > 0).length;
  const passwordUsers = users.length - googleUsers;
  const remappedUsers = [...userIdMap].filter(
    ([sourceUid, targetUid]) => sourceUid !== targetUid
  ).length;

  console.log(
    `${applyChanges ? "Migrating" : "Would migrate"} ${users.length} Neon Auth users ` +
      `(${googleUsers} with Google sign-in, ${passwordUsers} without a linked Google account); ` +
      `${existingByNeonUid.size} already exist in Firebase.`
  );
  if (remappedUsers > 0) {
    console.log(
      `${remappedUsers} Neon user(s) matched an existing Firebase account by email; ` +
        `their Firebase UIDs will be retained and matching user_id references remapped.`
    );
  }
  if (!applyChanges) return userIdMap;

  const successfullyImported = new Set(existingByNeonUid.keys());
  const importErrors = [];
  for (let offset = 0; offset < usersToImport.length; offset += 1000) {
    const batch = usersToImport.slice(offset, offset + 1000);
    const result = await firebaseAuth.importUsers(
      batch.map((user) => ({
        uid: user.uid,
        email: user.email,
        displayName: user.displayName,
        emailVerified: user.emailVerified,
        photoURL: user.photoURL,
        disabled: user.disabled,
        providerData: user.providerData,
        metadata: user.createdAt
          ? { creationTime: user.createdAt.toUTCString() }
          : undefined,
      }))
    );

    const failedIndexes = new Set(result.errors.map((error) => error.index));
    for (const [index, user] of batch.entries()) {
      if (failedIndexes.has(index)) {
        const importError = result.errors.find((error) => error.index === index);
        importErrors.push(
          `Firebase rejected Neon user ID ${user.uid}: ${importError?.error.message ?? "unknown error"}`
        );
      } else {
        successfullyImported.add(user.uid);
      }
    }
  }

  const migratedUsers = users.filter((user) => successfullyImported.has(user.uid));
  for (let offset = 0; offset < migratedUsers.length; offset += 400) {
    const batchUsers = migratedUsers.slice(offset, offset + 400);
    const refs = batchUsers.map((user) =>
      firestore.collection("users").doc(userIdMap.get(user.uid))
    );
    const snapshots = await firestore.getAll(...refs);
    const batch = firestore.batch();

    for (const [index, user] of batchUsers.entries()) {
      const targetUid = userIdMap.get(user.uid);
      const data = {
        uid: targetUid,
        email: user.email,
        name: user.displayName ?? "",
        ...(user.createdAt ? { createdAt: user.createdAt } : {}),
        ...(user.role ? { role: user.role } : {}),
        ...(!user.role && !snapshots[index].exists ? { role: "client" } : {}),
      };
      batch.set(refs[index], data, { merge: true });
    }
    await batch.commit();
  }

  if (importErrors.length > 0) {
    throw new Error(
      `${importErrors.length} Firebase user import(s) failed after successful users and profiles were saved:\n` +
        importErrors.join("\n")
    );
  }

  return userIdMap;
}

function toFirestoreValue(value) {
  if (typeof value === "bigint") return value.toString();
  if (value === null || value === undefined || value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => item === undefined ? null : toFirestoreValue(item));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, toFirestoreValue(item)])
    );
  }
  return value;
}

function documentId(table, row) {
  if (table === "config") return "1";
  if (row.id === null || row.id === undefined) {
    throw new Error(`A row in ${table} has no id; refusing to generate an unstable document ID.`);
  }

  const id = String(row.id);
  if (!id || id.includes("/")) {
    throw new Error(`A row in ${table} has an invalid Firestore document ID.`);
  }
  return id;
}

function convertRow(table, row) {
  const data = { ...row };

  if (table === "config") {
    const config = {
      slotDuration: row.slotduration ?? row.slot_duration ?? row.slotDuration,
      bufferMinutes: row.bufferminutes ?? row.buffer_minutes ?? row.bufferMinutes,
      minAdvanceDays: row.minadvancedays ?? row.min_advance_days ?? row.minAdvanceDays,
      maxAdvanceMonths:
        row.maxadvancemonths ?? row.max_advance_months ?? row.maxAdvanceMonths,
      businessStartHour:
        row.businessstarthour ?? row.business_start_hour ?? row.businessStartHour,
      businessEndHour:
        row.businessendhour ?? row.business_end_hour ?? row.businessEndHour,
    };
    return Object.fromEntries(
      Object.entries(config).filter(([, value]) => value !== undefined)
    );
  }

  if (data.id !== undefined) data.id = String(data.id);
  if (table === "booking_data" && data.booking_id !== undefined) {
    data.booking_id = String(data.booking_id);
  }

  return toFirestoreValue(data);
}

async function migrateSource(source, userIdMap) {
  let rows;
  try {
    rows = await source.fetch();
  } catch (error) {
    if (error?.code === "42P01") {
      console.log(`Skipping public.${source.table}: table does not exist.`);
      return;
    }
    throw new Error(`Failed to read public.${source.table}.`, { cause: error });
  }

  if (source.table === "config" && rows.length > 1) {
    throw new Error(
      `public.config has ${rows.length} rows, but Firebase uses one config/1 document.`
    );
  }

  const documents = rows.map((row) => {
    const data = convertRow(source.table, row);
    const sourceUserId = data.user_id == null ? undefined : String(data.user_id);
    if (sourceUserId && userIdMap.has(sourceUserId)) {
      data.user_id = userIdMap.get(sourceUserId);
    }

    return {
      id: documentId(source.table, row),
      data,
    };
  });

  console.log(
    `${applyChanges ? "Migrating" : "Would migrate"} ${documents.length} ` +
      `rows from public.${source.table} to ${source.collection}.`
  );

  if (!applyChanges) return;

  const target = firestore.collection(source.collection);
  for (let offset = 0; offset < documents.length; offset += 400) {
    const batch = firestore.batch();
    for (const item of documents.slice(offset, offset + 400)) {
      batch.set(target.doc(item.id), item.data, { merge: true });
    }
    await batch.commit();
  }
}

async function main() {
  console.log(
    applyChanges
      ? `${usersOnly ? "Migrating users only" : "Writing data"} to Firebase project ${projectId}. Existing matching documents will be merged.`
      : `Dry run for Firebase project ${projectId}${usersOnly ? " (users only)" : ""}; pass --apply to write data.`
  );

  const userIdMap = await migrateUsers();

  if (!usersOnly) {
    for (const source of sources) {
      await migrateSource(source, userIdMap);
    }
  }

  console.log(
    applyChanges
      ? "Migration complete."
      : "Dry run complete; no Firebase data was changed."
  );
}

main().catch((error) => {
  console.error("Migration failed:", error);
  process.exitCode = 1;
});
