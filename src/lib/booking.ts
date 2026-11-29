export type BookingStatus = "pending" | "completed" | "rescheduled" | "cancelled";

export interface Booking {
  id: string;
  status: BookingStatus;
  date: string;
  start_time: string;
  end_time: string;
  updated_at: string | null;
  duration: number;
}

export {
  addBooking,
  deleteBookingDetailByID,
  getBookingDetailsByID,
  getBookings,
  getBookingsByUserId,
  getBulkBookings,
  updateBooking,
  updateBookingStatus,
} from "./booking.fb";
export type { BookingClientData, BookingDetails } from "./booking.fb";
