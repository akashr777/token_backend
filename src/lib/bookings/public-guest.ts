import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizeMobileNumber } from '../auth/phone.ts'
import { isValidUuid } from '../clinics/validation.ts'
import { mapDatabaseError, type PostgresErrorLike } from '../http/db-errors.ts'
import type { ServiceResult } from '../clinics/service.ts'

export type PublicBookingGender = 'Female' | 'Male' | 'Other'
export type PublicBookingFor = 'self' | 'other'

export interface PublicGuestBookingInput {
  session_date_id: string
  patient_name: string
  patient_phone: string
  patient_gender: PublicBookingGender
  booking_for: PublicBookingFor
}

export interface PublicGuestBookingConfirmation {
  bookingId: string
  tokenNumber: number
  bookedAt: string
  statusToken?: string
}

export interface PublicGuestQueueEntry {
  booking_id: string
  patient_name: string
  token_number: number
  booking_status: string
  booked_at: string | null
  session_date_id: string
  session_date: string | null
  session_name: string | null
  start_time: string | null
  end_time: string | null
  doctor_name: string | null
  doctor_specialization: string | null
  clinic_id: string | null
  clinic_name: string | null
  current_token: number
  next_token: number
  patients_ahead: number
  queue_updated_at: string | null
}

type RpcClient = SupabaseClient & {
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: PostgresErrorLike | null }>
}

type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; errors: Record<string, string> }

const GENDER_NORMALIZATION: Record<string, PublicBookingGender> = {
  female: 'Female',
  male: 'Male',
  other: 'Other',
}

export function normalizePublicBookingPhoneDigits(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  return digits.length === 10 ? `91${digits}` : digits
}

export function validatePublicGuestBookingInput(
  raw: unknown
): ValidationResult<PublicGuestBookingInput> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const body = raw as Record<string, unknown>
  const errors: Record<string, string> = {}

  const sessionDateId =
    typeof body.session_date_id === 'string' ? body.session_date_id.trim() : ''
  if (!isValidUuid(sessionDateId)) {
    errors.session_date_id = 'session_date_id must be a valid UUID.'
  }

  const patientName =
    typeof body.patient_name === 'string' ? body.patient_name.trim() : ''
  if (patientName.length < 2 || patientName.length > 120) {
    errors.patient_name = 'patient_name must be between 2 and 120 characters.'
  }

  const rawPhone =
    typeof body.patient_phone === 'string' ? body.patient_phone.trim() : ''
  const normalizedPhone = normalizeMobileNumber(rawPhone, '+91')
  let e164Phone = ''
  if (!normalizedPhone.ok) {
    errors.patient_phone = normalizedPhone.error
  } else {
    const digits = normalizedPhone.e164.replace(/\D/g, '')
    if (digits.length < 10 || digits.length > 15) {
      errors.patient_phone = 'patient_phone must contain 10 to 15 digits.'
    } else {
      e164Phone = normalizedPhone.e164
    }
  }

  const rawGender =
    typeof body.patient_gender === 'string'
      ? body.patient_gender.trim().toLowerCase()
      : ''
  const patientGender = GENDER_NORMALIZATION[rawGender]
  if (!patientGender) {
    errors.patient_gender = 'patient_gender must be Female, Male, or Other.'
  }

  let bookingFor: PublicBookingFor = 'self'
  if (body.booking_for !== undefined && body.booking_for !== null) {
    const rawBookingFor =
      typeof body.booking_for === 'string'
        ? body.booking_for.trim().toLowerCase()
        : ''
    if (rawBookingFor !== 'self' && rawBookingFor !== 'other') {
      errors.booking_for = 'booking_for must be self or other.'
    } else {
      bookingFor = rawBookingFor
    }
  }

  if (Object.keys(errors).length > 0 || !e164Phone || !patientGender) {
    return {
      ok: false,
      message: Object.values(errors)[0] ?? 'Invalid public booking payload.',
      errors,
    }
  }

  return {
    ok: true,
    data: {
      session_date_id: sessionDateId,
      patient_name: patientName,
      patient_phone: e164Phone,
      patient_gender: patientGender,
      booking_for: bookingFor,
    },
  }
}

export async function createPublicGuestBooking(
  supabase: SupabaseClient,
  input: PublicGuestBookingInput
): Promise<ServiceResult<PublicGuestBookingConfirmation>> {
  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('book_guest_token', {
    p_session_date_id: input.session_date_id,
    p_patient_name: input.patient_name,
    p_patient_phone: input.patient_phone,
    p_patient_gender: input.patient_gender,
    p_booking_for: input.booking_for,
  })

  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        status: 409,
        message:
          error.message ||
          'Patient already has an active booking in this session.',
      }
    }
    if (
      error.code === 'P0001' &&
      (error.message ?? '').toLowerCase().includes('booking limit reached')
    ) {
      return {
        ok: false,
        status: 429,
        message: error.message || 'Booking limit reached for this mobile number.',
      }
    }
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Booking service did not return a token confirmation.',
    }
  }

  const rec = row as Record<string, unknown>
  const bookingId =
    typeof rec.booking_id === 'string'
      ? rec.booking_id
      : typeof rec.id === 'string'
        ? rec.id
        : null
  const tokenNumber =
    typeof rec.token_number === 'number' ? rec.token_number : null
  const bookedAt =
    typeof rec.booked_at === 'string' && rec.booked_at
      ? rec.booked_at
      : new Date().toISOString()
  const statusToken =
    typeof rec.status_token === 'string' && rec.status_token
      ? rec.status_token
      : undefined

  if (!bookingId || tokenNumber === null) {
    return {
      ok: false,
      status: 500,
      message: 'Invalid booking confirmation returned by database.',
    }
  }

  return {
    ok: true,
    status: 201,
    data: {
      bookingId,
      tokenNumber,
      bookedAt,
      ...(statusToken ? { statusToken } : {}),
    },
  }
}

export async function getPublicGuestBookingQueue(
  supabase: SupabaseClient,
  bookingId: string,
  credentials: { phone?: string | null; statusToken?: string | null }
): Promise<ServiceResult<PublicGuestQueueEntry>> {
  if (!isValidUuid(bookingId)) {
    return {
      ok: false,
      status: 400,
      message: 'Invalid bookingId UUID.',
      errors: { bookingId: 'bookingId must be a valid UUID.' },
    }
  }

  const statusToken = credentials.statusToken?.trim() || null
  let normalizedPhone: string | null = null
  if (credentials.phone?.trim()) {
    const phoneCheck = normalizeMobileNumber(credentials.phone, '+91')
    if (!phoneCheck.ok) {
      return {
        ok: false,
        status: 400,
        message: phoneCheck.error,
        errors: { phone: phoneCheck.error },
      }
    }
    normalizedPhone = phoneCheck.e164
  }

  if (!statusToken && !normalizedPhone) {
    return {
      ok: false,
      status: 401,
      message: 'Provide a booking status token or patient phone number to view queue status.',
    }
  }

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('get_guest_booking_queue', {
    p_booking_id: bookingId.trim(),
    p_patient_phone: normalizedPhone,
    p_status_token: statusToken,
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return { ok: false, status: 404, message: 'Booking queue status not found.' }
  }

  return { ok: true, status: 200, data: row as PublicGuestQueueEntry }
}
