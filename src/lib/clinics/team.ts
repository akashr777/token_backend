import type { SupabaseClient } from '@supabase/supabase-js'
import { mapDatabaseError } from '../http/db-errors.ts'
import {
  ensureClinicApprovedForOwnerMutation,
  getManagedClinicById,
  isDoctorAssignedToClinic,
  type AuthenticatedActor,
  type ServiceResult,
} from './service.ts'
import type { ClinicRow, DoctorRow } from './types.ts'
import type {
  ClinicBookingStatus,
  CreateDoctorSessionInput,
  CreateSessionDateInput,
  UpdateDoctorSessionInput,
  UpdateSessionDateInput,
} from './validation.ts'

export interface DoctorSessionRow {
  id: string
  doctor_id: string
  session_name: string
  start_time: string
  end_time: string
  token_limit: number
  is_active: boolean | null
  created_at: string | null
}

export interface SessionDateRow {
  id: string
  session_id: string
  session_date: string
  token_limit: number
  is_enabled: boolean | null
  created_at: string | null
}

export interface ClinicBookingSummary {
  id: string
  session_date_id: string
  patient_id: string | null
  token_number: number
  booking_type: 'online' | 'walk_in' | 'phone'
  booking_status: ClinicBookingStatus
  booked_at: string | null
  booked_by_profile_id: string | null
  patient_name: string | null
  patient_phone: string | null
  session_id: string | null
  session_name: string | null
  session_date: string | null
  doctor_id: string | null
  doctor_name: string | null
  doctor_specialization: string | null
  current_token: number | null
  next_token: number | null
}

export interface CreateClinicBookingInput {
  session_date_id: string
  booking_type: 'walk_in' | 'phone'
  patient_id?: string | null
  patient?: {
    full_name: string
    mobile_number: string
    gender?: string | null
  } | null
}

type RpcClient = SupabaseClient & {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { code?: string | null; message?: string | null } | null }>
}

function fail<T>(status: number, message: string): ServiceResult<T> {
  return { ok: false, status, message }
}

function fromDbError<T>(error: { code?: string | null; message?: string | null } | null): ServiceResult<T> {
  const mapped = mapDatabaseError(error)
  return { ok: false, status: mapped.status, message: mapped.message }
}

/**
 * Clinic access gate shared by team endpoints.
 * - super_admin: any clinic
 * - clinic_owner: only own clinic (via getManagedClinicById)
 * - doctor: only clinics with an active doctor assignment
 * Returns the clinic row when access is granted.
 */
async function assertClinicAccess(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string
): Promise<ServiceResult<ClinicRow>> {
  const result = await getManagedClinicById(supabase, actor, clinicId)
  if (!result.ok) {
    return fail(result.status, result.message)
  }
  return result
}

async function assertClinicMutationAccess(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return fail(403, 'Only clinic owners or super admins can perform this action.')
  }
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return clinic
  const approved = ensureClinicApprovedForOwnerMutation(actor, clinic.data)
  if (!approved.ok) return fail(approved.status, approved.message)
  return clinic
}

interface SessionContext {
  session: DoctorSessionRow
  doctor: DoctorRow
  clinicId: string
}

async function resolveSessionContext(
  supabase: SupabaseClient,
  sessionId: string
): Promise<ServiceResult<SessionContext>> {
  const { data: session, error } = await supabase
    .from('doctor_sessions')
    .select('*')
    .eq('id', sessionId)
    .maybeSingle()
  if (error) return fromDbError(error)
  if (!session) return fail(404, 'Doctor session not found.')

  const { data: doctor, error: doctorError } = await supabase
    .from('doctors')
    .select('*')
    .eq('id', (session as DoctorSessionRow).doctor_id)
    .maybeSingle()
  if (doctorError) return fromDbError(doctorError)
  if (!doctor) return fail(404, 'Session doctor not found.')

  return {
    ok: true,
    status: 200,
    data: {
      session: session as DoctorSessionRow,
      doctor: doctor as DoctorRow,
      clinicId: (doctor as DoctorRow).clinic_id,
    },
  }
}

interface SessionDateContext {
  sessionDate: SessionDateRow
  session: DoctorSessionRow
  doctor: DoctorRow
  clinicId: string
}

async function resolveSessionDateContext(
  supabase: SupabaseClient,
  sessionDateId: string
): Promise<ServiceResult<SessionDateContext>> {
  const { data: sessionDate, error } = await supabase
    .from('session_dates')
    .select('*')
    .eq('id', sessionDateId)
    .maybeSingle()
  if (error) return fromDbError(error)
  if (!sessionDate) return fail(404, 'Session date not found.')

  const sessionCtx = await resolveSessionContext(
    supabase,
    (sessionDate as SessionDateRow).session_id
  )
  if (!sessionCtx.ok) return sessionCtx

  return {
    ok: true,
    status: 200,
    data: {
      sessionDate: sessionDate as SessionDateRow,
      session: sessionCtx.data.session,
      doctor: sessionCtx.data.doctor,
      clinicId: sessionCtx.data.clinicId,
    },
  }
}

async function clinicSessions(
  supabase: SupabaseClient,
  clinicId: string
): Promise<ServiceResult<DoctorSessionRow[]>> {
  const { data: doctors, error: doctorsError } = await supabase
    .from('doctors')
    .select('id')
    .eq('clinic_id', clinicId)
  if (doctorsError) return fromDbError(doctorsError)

  const doctorIds = ((doctors ?? []) as Array<{ id: string }>).map((d) => d.id)
  if (doctorIds.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  const { data, error } = await supabase
    .from('doctor_sessions')
    .select('*')
    .in('doctor_id', doctorIds)
    .order('start_time', { ascending: true })
  if (error) return fromDbError(error)

  return { ok: true, status: 200, data: (data ?? []) as DoctorSessionRow[] }
}

// ---------------------------------------------------------------------------
// Doctor sessions
// ---------------------------------------------------------------------------

export async function listClinicSessions(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  options?: { doctorId?: string; isActive?: boolean }
): Promise<ServiceResult<DoctorSessionRow[]>> {
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  let sessions = await clinicSessions(supabase, clinicId)
  if (!sessions.ok) return sessions

  if (options?.doctorId) {
    sessions = {
      ok: true,
      status: 200,
      data: sessions.data.filter((s) => s.doctor_id === options.doctorId),
    }
  }
  if (options?.isActive !== undefined) {
    sessions = {
      ok: true,
      status: 200,
      data: sessions.data.filter((s) => Boolean(s.is_active) === options.isActive),
    }
  }
  return sessions
}

export async function createClinicSession(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: CreateDoctorSessionInput
): Promise<ServiceResult<DoctorSessionRow>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const { data: doctor, error: doctorError } = await supabase
    .from('doctors')
    .select('*')
    .eq('id', input.doctor_id)
    .eq('clinic_id', clinicId)
    .maybeSingle()
  if (doctorError) return fromDbError(doctorError)
  if (!doctor) {
    return fail(404, 'Doctor not found in this clinic.')
  }
  if ((doctor as DoctorRow).is_active !== true) {
    return fail(409, 'Cannot create a session for an inactive doctor.')
  }

  const { data, error } = await supabase
    .from('doctor_sessions')
    .insert({
      doctor_id: input.doctor_id,
      session_name: input.session_name,
      start_time: input.start_time,
      end_time: input.end_time,
      token_limit: input.token_limit,
      ...(input.is_active !== undefined ? { is_active: input.is_active } : {}),
    })
    .select('*')
    .single()
  if (error) return fromDbError(error)

  return { ok: true, status: 201, data: data as DoctorSessionRow }
}

export async function updateClinicSession(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionId: string,
  input: UpdateDoctorSessionInput
): Promise<ServiceResult<DoctorSessionRow>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionContext(supabase, sessionId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Doctor session not found in this clinic.')
  }

  // Cross-field time validation against stored values when only one side changes.
  const nextStart = input.start_time ?? ctx.data.session.start_time
  const nextEnd = input.end_time ?? ctx.data.session.end_time
  if (String(nextEnd).slice(0, 5) <= String(nextStart).slice(0, 5)) {
    return fail(400, 'end_time must be after start_time.')
  }

  const { data, error } = await supabase
    .from('doctor_sessions')
    .update(input)
    .eq('id', sessionId)
    .select('*')
    .maybeSingle()
  if (error) return fromDbError(error)
  if (!data) return fail(404, 'Doctor session not found in this clinic.')

  return { ok: true, status: 200, data: data as DoctorSessionRow }
}

export async function deleteClinicSession(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionId: string
): Promise<ServiceResult<{ id: string }>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionContext(supabase, sessionId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Doctor session not found in this clinic.')
  }

  const { data: dates, error: datesError } = await supabase
    .from('session_dates')
    .select('id')
    .eq('session_id', sessionId)
    .limit(1)
  if (datesError) return fromDbError(datesError)
  if (Array.isArray(dates) && dates.length > 0) {
    return fail(409, 'This session has session dates. Delete its dates before deleting the session.')
  }

  const { error } = await supabase.from('doctor_sessions').delete().eq('id', sessionId)
  if (error) return fromDbError(error)

  return { ok: true, status: 200, data: { id: sessionId } }
}

// ---------------------------------------------------------------------------
// Session dates
// ---------------------------------------------------------------------------

export async function listClinicSessionDates(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  options?: { sessionId?: string; fromDate?: string; toDate?: string }
): Promise<ServiceResult<SessionDateRow[]>> {
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const sessions = await clinicSessions(supabase, clinicId)
  if (!sessions.ok) return sessions

  const sessionIds = sessions.data.map((s) => s.id)
  if (options?.sessionId) {
    if (!sessionIds.includes(options.sessionId)) {
      return fail(404, 'Doctor session not found in this clinic.')
    }
    sessionIds.length = 0
    sessionIds.push(options.sessionId)
  }
  if (sessionIds.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  let query = supabase
    .from('session_dates')
    .select('*')
    .in('session_id', sessionIds)
    .order('session_date', { ascending: true })

  if (options?.fromDate) query = query.gte('session_date', options.fromDate)
  if (options?.toDate) query = query.lte('session_date', options.toDate)

  const { data, error } = await query
  if (error) return fromDbError(error)

  return { ok: true, status: 200, data: (data ?? []) as SessionDateRow[] }
}

export async function createClinicSessionDate(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: CreateSessionDateInput
): Promise<ServiceResult<SessionDateRow>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionContext(supabase, input.session_id)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Doctor session not found in this clinic.')
  }

  const { data: existing, error: existingError } = await supabase
    .from('session_dates')
    .select('id')
    .eq('session_id', input.session_id)
    .eq('session_date', input.session_date)
    .limit(1)
  if (existingError) return fromDbError(existingError)
  if (Array.isArray(existing) && existing.length > 0) {
    return fail(409, 'A session date already exists for this session and date.')
  }

  const { data, error } = await supabase
    .from('session_dates')
    .insert({
      session_id: input.session_id,
      session_date: input.session_date,
      token_limit: input.token_limit ?? ctx.data.session.token_limit,
      is_enabled: input.is_enabled ?? true,
    })
    .select('*')
    .single()
  if (error) return fromDbError(error)

  return { ok: true, status: 201, data: data as SessionDateRow }
}

export async function updateClinicSessionDate(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionDateId: string,
  input: UpdateSessionDateInput
): Promise<ServiceResult<SessionDateRow>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionDateContext(supabase, sessionDateId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Session date not found in this clinic.')
  }

  if (input.session_date && input.session_date !== ctx.data.sessionDate.session_date) {
    const { data: existing, error: existingError } = await supabase
      .from('session_dates')
      .select('id')
      .eq('session_id', ctx.data.sessionDate.session_id)
      .eq('session_date', input.session_date)
      .neq('id', sessionDateId)
      .limit(1)
    if (existingError) return fromDbError(existingError)
    if (Array.isArray(existing) && existing.length > 0) {
      return fail(409, 'A session date already exists for this session and date.')
    }
  }

  const { data, error } = await supabase
    .from('session_dates')
    .update(input)
    .eq('id', sessionDateId)
    .select('*')
    .maybeSingle()
  if (error) return fromDbError(error)
  if (!data) return fail(404, 'Session date not found in this clinic.')

  return { ok: true, status: 200, data: data as SessionDateRow }
}

export async function deleteClinicSessionDate(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionDateId: string
): Promise<ServiceResult<{ id: string }>> {
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionDateContext(supabase, sessionDateId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Session date not found in this clinic.')
  }

  const { data: bookings, error: bookingsError } = await supabase
    .from('bookings')
    .select('id')
    .eq('session_date_id', sessionDateId)
    .limit(1)
  if (bookingsError) return fromDbError(bookingsError)
  if (Array.isArray(bookings) && bookings.length > 0) {
    return fail(409, 'This session date has bookings and cannot be deleted.')
  }

  const { error } = await supabase.from('session_dates').delete().eq('id', sessionDateId)
  if (error) return fromDbError(error)

  return { ok: true, status: 200, data: { id: sessionDateId } }
}

// ---------------------------------------------------------------------------
// Clinic bookings & live queue (secure RPCs)
// ---------------------------------------------------------------------------

interface BookingRow {
  id: string
  session_date_id: string
  patient_id: string | null
  token_number: number
  booking_type: 'online' | 'walk_in' | 'phone'
  booking_status: ClinicBookingStatus
  booked_at: string | null
  booked_by_profile_id: string | null
}

export async function listClinicBookings(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  options?: { date?: string; status?: ClinicBookingStatus }
): Promise<ServiceResult<ClinicBookingSummary[]>> {
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const sessions = await clinicSessions(supabase, clinicId)
  if (!sessions.ok) return sessions
  const sessionMap = new Map(sessions.data.map((s) => [s.id, s]))
  const sessionIds = [...sessionMap.keys()]
  if (sessionIds.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  let datesQuery = supabase
    .from('session_dates')
    .select('*')
    .in('session_id', sessionIds)
  if (options?.date) {
    datesQuery = datesQuery.eq('session_date', options.date)
  }
  const { data: dates, error: datesError } = await datesQuery
  if (datesError) return fromDbError(datesError)

  const sessionDates = (dates ?? []) as SessionDateRow[]
  if (sessionDates.length === 0) {
    return { ok: true, status: 200, data: [] }
  }
  const sessionDateMap = new Map(sessionDates.map((sd) => [sd.id, sd]))
  const sessionDateIds = sessionDates.map((sd) => sd.id)

  let bookingsQuery = supabase
    .from('bookings')
    .select('*')
    .in('session_date_id', sessionDateIds)
    .order('booked_at', { ascending: false })
    .limit(500)
  if (options?.status) {
    bookingsQuery = bookingsQuery.eq('booking_status', options.status)
  }
  const { data: bookingsData, error: bookingsError } = await bookingsQuery
  if (bookingsError) return fromDbError(bookingsError)

  const bookings = (bookingsData ?? []) as BookingRow[]
  if (bookings.length === 0) {
    return { ok: true, status: 200, data: [] }
  }

  const patientIds = [
    ...new Set(bookings.map((b) => b.patient_id).filter((id): id is string => Boolean(id))),
  ]
  const patientMap = new Map<
    string,
    { full_name: string | null; mobile_number: string | null }
  >()
  if (patientIds.length > 0) {
    const { data: patients, error: patientsError } = await supabase
      .from('patients')
      .select('id, full_name, mobile_number')
      .in('id', patientIds)
    if (patientsError) return fromDbError(patientsError)
    for (const p of (patients ?? []) as Array<{
      id: string
      full_name: string | null
      mobile_number: string | null
    }>) {
      patientMap.set(p.id, p)
    }
  }

  const { data: doctorsData, error: doctorsError } = await supabase
    .from('doctors')
    .select('*')
    .eq('clinic_id', clinicId)
  if (doctorsError) return fromDbError(doctorsError)
  const doctorMap = new Map(
    ((doctorsData ?? []) as DoctorRow[]).map((d) => [d.id, d])
  )

  const { data: queueData, error: queueError } = await supabase
    .from('queue_states')
    .select('*')
    .in('session_date_id', sessionDateIds)
  if (queueError) return fromDbError(queueError)
  const queueMap = new Map(
    ((queueData ?? []) as Array<{
      session_date_id: string
      current_token: number
      next_token: number
    }>).map((q) => [q.session_date_id, q])
  )

  const summaries: ClinicBookingSummary[] = bookings.map((b) => {
    const sd = sessionDateMap.get(b.session_date_id)
    const session = sd ? sessionMap.get(sd.session_id) : undefined
    const doctor = session ? doctorMap.get(session.doctor_id) : undefined
    const patient = b.patient_id ? patientMap.get(b.patient_id) : undefined
    const queue = queueMap.get(b.session_date_id)
    return {
      id: b.id,
      session_date_id: b.session_date_id,
      patient_id: b.patient_id,
      token_number: b.token_number,
      booking_type: b.booking_type,
      booking_status: b.booking_status,
      booked_at: b.booked_at,
      booked_by_profile_id: b.booked_by_profile_id,
      patient_name: patient?.full_name ?? null,
      patient_phone: patient?.mobile_number ?? null,
      session_id: session?.id ?? sd?.session_id ?? null,
      session_name: session?.session_name ?? null,
      session_date: sd?.session_date ?? null,
      doctor_id: doctor?.id ?? session?.doctor_id ?? null,
      doctor_name: doctor?.full_name ?? null,
      doctor_specialization: doctor?.specialization ?? null,
      current_token: queue?.current_token ?? null,
      next_token: queue?.next_token ?? null,
    }
  })

  return { ok: true, status: 200, data: summaries }
}

export async function createClinicBooking(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: CreateClinicBookingInput
): Promise<ServiceResult<ClinicBookingSummary>> {
  // book_token() only permits walk_in/phone for super_admin / approved clinic
  // owner, so mirror that here before any write.
  const clinic = await assertClinicMutationAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionDateContext(supabase, input.session_date_id)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Session date not found in this clinic.')
  }

  let patientId: string | null = input.patient_id ?? null

  if (!patientId) {
    if (!input.patient) {
      return fail(400, 'Provide either patient_id or patient details.')
    }
    const { data: patient, error: patientError } = await supabase
      .from('patients')
      .insert({
        clinic_id: clinicId,
        owner_profile_id: null,
        full_name: input.patient.full_name,
        mobile_number: input.patient.mobile_number,
        ...(input.patient.gender ? { gender: input.patient.gender } : {}),
      })
      .select('id')
      .single()
    if (patientError) return fromDbError(patientError)
    patientId = (patient as { id: string }).id
  }

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('book_token', {
    p_session_date_id: input.session_date_id,
    p_patient_id: patientId,
    p_booking_type: input.booking_type,
  })
  if (error) return fromDbError(error)

  const row = (Array.isArray(data) ? data[0] : data) as BookingRow | null
  if (!row) return fail(500, 'Booking did not return a token record.')

  return {
    ok: true,
    status: 201,
    data: {
      id: row.id,
      session_date_id: row.session_date_id,
      patient_id: row.patient_id,
      token_number: row.token_number,
      booking_type: row.booking_type,
      booking_status: row.booking_status,
      booked_at: row.booked_at,
      booked_by_profile_id: row.booked_by_profile_id,
      patient_name: input.patient?.full_name ?? null,
      patient_phone: input.patient?.mobile_number ?? null,
      session_id: ctx.data.session.id,
      session_name: ctx.data.session.session_name,
      session_date: ctx.data.sessionDate.session_date,
      doctor_id: ctx.data.doctor.id,
      doctor_name: ctx.data.doctor.full_name,
      doctor_specialization: ctx.data.doctor.specialization ?? null,
      current_token: null,
      next_token: null,
    },
  }
}

async function assertBookingInClinic(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  bookingId: string
): Promise<ServiceResult<{ booking: BookingRow; ctx: SessionDateContext }>> {
  const { data: booking, error } = await supabase
    .from('bookings')
    .select('*')
    .eq('id', bookingId)
    .maybeSingle()
  if (error) return fromDbError(error)
  if (!booking) return fail(404, 'Booking not found.')

  const ctx = await resolveSessionDateContext(
    supabase,
    (booking as BookingRow).session_date_id
  )
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Booking not found in this clinic.')
  }

  if (actor.role === 'doctor') {
    const assigned = await isDoctorAssignedToClinic(supabase, clinicId, actor.userId)
    if (!assigned) {
      return fail(403, 'Doctors cannot access clinics they are not assigned to.')
    }
    // Fine-grained own-session + can_manage_queue enforcement is in the RPCs;
    // additionally require the booking to belong to this doctor's row.
    if (ctx.data.doctor.profile_id !== actor.userId) {
      return fail(403, 'Doctors can only manage bookings for their own sessions.')
    }
  }

  return { ok: true, status: 200, data: { booking: booking as BookingRow, ctx: ctx.data } }
}

export async function updateClinicBookingStatus(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  bookingId: string,
  status: ClinicBookingStatus
): Promise<ServiceResult<BookingRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin' && actor.role !== 'doctor') {
    return fail(403, 'You do not have permission to update booking status.')
  }
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const found = await assertBookingInClinic(supabase, actor, clinicId, bookingId)
  if (!found.ok) return fail(found.status, found.message)

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('update_booking_status', {
    p_booking_id: bookingId,
    p_new_status: status,
  })
  if (error) return fromDbError(error)

  const row = (Array.isArray(data) ? data[0] : data) as BookingRow | null
  if (!row) return fail(500, 'Status update did not return a booking record.')
  return { ok: true, status: 200, data: row }
}

export async function cancelClinicBooking(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  bookingId: string
): Promise<ServiceResult<BookingRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin' && actor.role !== 'doctor') {
    return fail(403, 'You do not have permission to cancel booking.')
  }
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const found = await assertBookingInClinic(supabase, actor, clinicId, bookingId)
  if (!found.ok) return fail(found.status, found.message)

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('cancel_booking', {
    p_booking_id: bookingId,
  })
  if (error) return fromDbError(error)

  const row = (Array.isArray(data) ? data[0] : data) as BookingRow | null
  if (!row) return fail(500, 'Cancellation did not return a booking record.')
  return { ok: true, status: 200, data: row }
}

async function assertQueueAccess(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionDateId: string
): Promise<ServiceResult<SessionDateContext>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin' && actor.role !== 'doctor') {
    return fail(403, 'You do not have permission to manage the live queue.')
  }
  const clinic = await assertClinicAccess(supabase, actor, clinicId)
  if (!clinic.ok) return fail(clinic.status, clinic.message)

  const ctx = await resolveSessionDateContext(supabase, sessionDateId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)
  if (ctx.data.clinicId !== clinicId) {
    return fail(404, 'Session date not found in this clinic.')
  }
  if (
    actor.role === 'doctor' &&
    ctx.data.doctor.profile_id !== actor.userId
  ) {
    return fail(403, 'Doctors can only manage queues for their own sessions.')
  }
  return ctx
}

export async function callNextClinicToken(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionDateId: string
): Promise<ServiceResult<unknown>> {
  const ctx = await assertQueueAccess(supabase, actor, clinicId, sessionDateId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('call_next_token', {
    p_session_date_id: sessionDateId,
  })
  if (error) return fromDbError(error)
  return { ok: true, status: 200, data: Array.isArray(data) ? data[0] : data }
}

export async function setClinicCurrentToken(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  sessionDateId: string,
  currentToken: number
): Promise<ServiceResult<unknown>> {
  const ctx = await assertQueueAccess(supabase, actor, clinicId, sessionDateId)
  if (!ctx.ok) return fail(ctx.status, ctx.message)

  const rpcClient = supabase as RpcClient
  const { data, error } = await rpcClient.rpc('set_current_token', {
    p_session_date_id: sessionDateId,
    p_current_token: currentToken,
  })
  if (error) return fromDbError(error)
  return { ok: true, status: 200, data: Array.isArray(data) ? data[0] : data }
}
