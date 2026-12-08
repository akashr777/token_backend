import type { SupabaseClient } from '@supabase/supabase-js'
import type { AuthenticatedActor, ServiceResult } from '../clinics/service.ts'
import { isValidUuid } from '../clinics/validation.ts'
import { mapDatabaseError, type PostgresErrorLike } from '../http/db-errors.ts'
import type {
  BookingStatus,
  BookingType,
  CancelledBookingResult,
  PatientBookingSummary,
  PatientLiveQueueEntry,
} from './types.ts'

const ACTIVE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'booked',
  'waiting',
  'consulting',
]

type RpcSupabaseClient = SupabaseClient & {
  rpc?: (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: PostgresErrorLike | null }>
}

interface PatientProfileRow {
  id: string
  full_name: string
  owner_profile_id?: string | null
}

interface BookingRow {
  id: string
  session_date_id: string
  patient_id: string
  token_number: number
  booking_type: BookingType
  booking_status: BookingStatus
  booked_at: string | null
}

interface SessionDateRow {
  id: string
  session_id: string
  session_date: string
}

interface DoctorSessionRow {
  id: string
  doctor_id: string
  session_name: string
  start_time: string
  end_time: string
}

interface PublicDoctorRow {
  id: string
  clinic_id: string
  full_name: string
  specialization: string | null
  is_active: boolean
}

interface ClinicRow {
  id: string
  clinic_name: string
}

interface QueueStateRow {
  session_date_id: string
  current_token: number
  next_token: number
}

export async function listMyBookings(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  options?: { activeOnly?: boolean }
): Promise<ServiceResult<PatientBookingSummary[]>> {
  // Always scope to patient profiles owned by the authenticated user.
  const { data: ownedPatients, error: patientsError } = await supabase
    .from('patients')
    .select('id, full_name')
    .eq('owner_profile_id', actor.userId)

  if (patientsError) {
    const mapped = mapDatabaseError(patientsError)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const patients = (ownedPatients ?? []) as PatientProfileRow[]
  if (patients.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  const patientMap = new Map(patients.map((p) => [p.id, p]))
  const patientIds = patients.map((p) => p.id)

  let bookingsQuery = supabase
    .from('bookings')
    .select('id, session_date_id, patient_id, token_number, booking_type, booking_status, booked_at')
    .in('patient_id', patientIds)
    .order('booked_at', { ascending: false })

  if (options?.activeOnly) {
    bookingsQuery = bookingsQuery.in('booking_status', [...ACTIVE_BOOKING_STATUSES])
  }

  const { data: bookingRows, error: bookingsError } = await bookingsQuery
  if (bookingsError) {
    const mapped = mapDatabaseError(bookingsError)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const bookings = (bookingRows ?? []) as BookingRow[]
  if (bookings.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  const sessionDateIds = Array.from(new Set(bookings.map((b) => b.session_date_id)))

  const [sessionDatesRes, queueStatesRes, publicDoctorsRes] = await Promise.all([
    supabase
      .from('session_dates')
      .select('id, session_id, session_date')
      .in('id', sessionDateIds),
    supabase
      .from('queue_states')
      .select('session_date_id, current_token, next_token')
      .in('session_date_id', sessionDateIds),
    typeof (supabase as RpcSupabaseClient).rpc === 'function'
      ? (supabase as RpcSupabaseClient).rpc!('get_public_doctors')
      : Promise.resolve({ data: [], error: null }),
  ])

  if (sessionDatesRes.error) {
    const mapped = mapDatabaseError(sessionDatesRes.error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }
  if (queueStatesRes.error) {
    const mapped = mapDatabaseError(queueStatesRes.error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }
  if (publicDoctorsRes.error) {
    const mapped = mapDatabaseError(publicDoctorsRes.error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const sessionDateMap = new Map(
    ((sessionDatesRes.data ?? []) as SessionDateRow[]).map((sd) => [sd.id, sd])
  )
  const queueMap = new Map(
    ((queueStatesRes.data ?? []) as QueueStateRow[]).map((qs) => [qs.session_date_id, qs])
  )
  const doctorMap = new Map(
    ((publicDoctorsRes.data ?? []) as PublicDoctorRow[]).map((d) => [d.id, d])
  )

  const sessionIds = Array.from(
    new Set(
      Array.from(sessionDateMap.values())
        .map((sd) => sd.session_id)
        .filter(Boolean)
    )
  )

  const sessionMap = new Map<string, DoctorSessionRow>()
  if (sessionIds.length > 0) {
    const { data: sessionRows, error: sessionsError } = await supabase
      .from('doctor_sessions')
      .select('id, doctor_id, session_name, start_time, end_time')
      .in('id', sessionIds)

    if (sessionsError) {
      const mapped = mapDatabaseError(sessionsError)
      return { ok: false, status: mapped.status, message: mapped.message }
    }

    for (const s of (sessionRows ?? []) as DoctorSessionRow[]) {
      sessionMap.set(s.id, s)
    }
  }

  const clinicIds = Array.from(
    new Set(
      Array.from(sessionMap.values())
        .map((s) => doctorMap.get(s.doctor_id)?.clinic_id)
        .filter((id): id is string => Boolean(id))
    )
  )

  const clinicMap = new Map<string, ClinicRow>()
  if (clinicIds.length > 0) {
    const { data: clinicRows, error: clinicsError } = await supabase
      .from('clinics')
      .select('id, clinic_name')
      .in('id', clinicIds)

    if (clinicsError) {
      const mapped = mapDatabaseError(clinicsError)
      return { ok: false, status: mapped.status, message: mapped.message }
    }

    for (const c of (clinicRows ?? []) as ClinicRow[]) {
      clinicMap.set(c.id, c)
    }
  }

  const summaries: PatientBookingSummary[] = bookings.map((b) => {
    const patient = patientMap.get(b.patient_id)
    const sd = sessionDateMap.get(b.session_date_id)
    const session = sd ? sessionMap.get(sd.session_id) : undefined
    const doctor = session ? doctorMap.get(session.doctor_id) : undefined
    const clinic = doctor ? clinicMap.get(doctor.clinic_id) : undefined
    const qs = queueMap.get(b.session_date_id)

    return {
      booking_id: b.id,
      patient_id: b.patient_id,
      patient_name: patient?.full_name ?? 'Patient',
      session_date_id: b.session_date_id,
      session_date: sd?.session_date ?? null,
      session_name: session?.session_name ?? null,
      start_time: session?.start_time ?? null,
      end_time: session?.end_time ?? null,
      doctor_id: doctor?.id ?? session?.doctor_id ?? null,
      doctor_name: doctor?.full_name ?? null,
      doctor_specialization: doctor?.specialization ?? null,
      clinic_id: clinic?.id ?? doctor?.clinic_id ?? null,
      clinic_name: clinic?.clinic_name ?? null,
      token_number: b.token_number,
      booking_type: b.booking_type,
      booking_status: b.booking_status,
      booked_at: b.booked_at,
      current_token: qs?.current_token ?? 0,
      next_token: qs?.next_token ?? 1,
    }
  })

  return { ok: true, status: 200, data: summaries }
}

export async function getMyBookingLiveQueue(
  supabase: SupabaseClient,
  _actor: AuthenticatedActor,
  bookingId: string
): Promise<ServiceResult<PatientLiveQueueEntry>> {
  if (!isValidUuid(bookingId)) {
    return { ok: false, status: 400, message: 'Invalid bookingId UUID.' }
  }

  const rpcClient = supabase as RpcSupabaseClient
  if (typeof rpcClient.rpc !== 'function') {
    return {
      ok: false,
      status: 500,
      message: 'Supabase RPC client is unavailable.',
    }
  }

  const { data, error } = await rpcClient.rpc('get_patient_live_queue', {
    p_booking_id: bookingId.trim(),
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = (Array.isArray(data) ? data[0] : data) as PatientLiveQueueEntry | null | undefined
  if (!row) {
    return { ok: false, status: 404, message: 'Booking not found.' }
  }

  return { ok: true, status: 200, data: row }
}

export async function cancelMyBooking(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  bookingId: string
): Promise<ServiceResult<CancelledBookingResult>> {
  if (!isValidUuid(bookingId)) {
    return { ok: false, status: 400, message: 'Invalid bookingId UUID.' }
  }

  const normalizedId = bookingId.trim()

  // Enforce strict patient-owner scoping even if caller holds clinic_owner/doctor/super_admin role.
  const { data: visibleBooking, error: visibleBookingError } = await supabase
    .from('bookings')
    .select('id, patient_id')
    .eq('id', normalizedId)
    .maybeSingle()

  if (visibleBookingError) {
    const mapped = mapDatabaseError(visibleBookingError)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  if (visibleBooking) {
    const { data: patientRow, error: patientError } = await supabase
      .from('patients')
      .select('id, owner_profile_id')
      .eq('id', (visibleBooking as { patient_id: string }).patient_id)
      .maybeSingle()

    if (patientError) {
      const mapped = mapDatabaseError(patientError)
      return { ok: false, status: mapped.status, message: mapped.message }
    }

    if (
      !patientRow ||
      (patientRow as PatientProfileRow).owner_profile_id !== actor.userId
    ) {
      return {
        ok: false,
        status: 403,
        message: 'You are not authorized to cancel this booking.',
      }
    }
  }

  const rpcClient = supabase as RpcSupabaseClient
  if (typeof rpcClient.rpc !== 'function') {
    return {
      ok: false,
      status: 500,
      message: 'Supabase RPC client is unavailable.',
    }
  }

  const { data, error } = await rpcClient.rpc('cancel_booking', {
    p_booking_id: normalizedId,
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const cancelled = (Array.isArray(data) ? data[0] : data) as
    | (CancelledBookingResult & { booked_by_profile_id?: string | null })
    | null
    | undefined

  if (!cancelled) {
    return { ok: false, status: 404, message: 'Booking not found.' }
  }

  return {
    ok: true,
    status: 200,
    data: {
      id: cancelled.id,
      session_date_id: cancelled.session_date_id,
      patient_id: cancelled.patient_id,
      token_number: cancelled.token_number,
      booking_type: cancelled.booking_type,
      booking_status: cancelled.booking_status,
      booked_at: cancelled.booked_at,
    },
  }
}
