export type BookingStatus =
  | 'booked'
  | 'waiting'
  | 'consulting'
  | 'completed'
  | 'cancelled'
  | 'skipped'

export type BookingType = 'online' | 'walk_in' | 'phone'

export interface PatientBookingSummary {
  booking_id: string
  patient_id: string
  patient_name: string
  session_date_id: string
  session_date: string | null
  session_name: string | null
  start_time: string | null
  end_time: string | null
  doctor_id: string | null
  doctor_name: string | null
  doctor_specialization: string | null
  clinic_id: string | null
  clinic_name: string | null
  token_number: number
  booking_type: BookingType
  booking_status: BookingStatus
  booked_at: string | null
  current_token: number
  next_token: number
}

export interface PatientLiveQueueEntry extends PatientBookingSummary {
  patients_ahead: number
  queue_updated_at: string | null
}

export interface CancelledBookingResult {
  id: string
  session_date_id: string
  patient_id: string
  token_number: number
  booking_type: BookingType
  booking_status: BookingStatus
  booked_at: string | null
}
