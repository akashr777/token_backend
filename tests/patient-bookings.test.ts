import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { resolveAuthenticatedActor } from '../src/lib/clinics/service.ts'
import {
  cancelMyBooking,
  getMyBookingLiveQueue,
  listMyBookings,
} from '../src/lib/bookings/service.ts'
import { mapDatabaseError } from '../src/lib/http/db-errors.ts'

const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const PATIENT_USER_1 = '22222222-2222-4222-8222-222222222222'
const PATIENT_USER_2 = '33333333-3333-4333-8333-333333333333'
const CLINIC_1 = '44444444-4444-4444-8444-444444444444'
const DOCTOR_1 = '55555555-5555-4555-8555-555555555555'
const SESSION_1 = '66666666-6666-4666-8666-666666666666'
const SESSION_DATE_1 = '77777777-7777-4777-8777-777777777777'
const PATIENT_REC_1 = '88888888-8888-4888-8888-888888888881'
const PATIENT_REC_2 = '88888888-8888-4888-8888-888888888882'
const BOOKING_DONE = '99999999-9999-4999-8999-999999999901'
const BOOKING_CANCELLED = '99999999-9999-4999-8999-999999999902'
const BOOKING_SKIPPED = '99999999-9999-4999-8999-999999999903'
const BOOKING_CONSULTING = '99999999-9999-4999-8999-999999999904'
const BOOKING_P1_TARGET = '99999999-9999-4999-8999-999999999905'
const BOOKING_P2 = '99999999-9999-4999-8999-999999999906'
const MISSING_BOOKING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

interface FakePatientDbState {
  clinics: Array<Record<string, unknown>>
  doctors: Array<Record<string, unknown>>
  doctor_sessions: Array<Record<string, unknown>>
  session_dates: Array<Record<string, unknown>>
  patients: Array<Record<string, unknown>>
  bookings: Array<Record<string, unknown>>
  queue_states: Array<Record<string, unknown>>
}

function createInitialDbState(): FakePatientDbState {
  return {
    clinics: [
      {
        id: CLINIC_1,
        clinic_name: 'Kochi Heart Clinic',
        owner_id: OWNER_ID,
        is_active: true,
      },
    ],
    doctors: [
      {
        id: DOCTOR_1,
        clinic_id: CLINIC_1,
        full_name: 'Dr. Meera Iyer',
        specialization: 'Cardiology',
        phone_number: '+919999900000',
        email: 'meera@private.in',
        is_active: true,
      },
    ],
    doctor_sessions: [
      {
        id: SESSION_1,
        doctor_id: DOCTOR_1,
        session_name: 'Morning OPD',
        start_time: '09:00:00',
        end_time: '13:00:00',
        is_active: true,
      },
    ],
    session_dates: [
      {
        id: SESSION_DATE_1,
        session_id: SESSION_1,
        session_date: '2026-12-07',
        token_limit: 25,
        is_enabled: true,
      },
    ],
    patients: [
      {
        id: PATIENT_REC_1,
        owner_profile_id: PATIENT_USER_1,
        clinic_id: null,
        full_name: 'Ananya Menon',
        mobile_number: '+919876511111',
      },
      {
        id: PATIENT_REC_2,
        owner_profile_id: PATIENT_USER_2,
        clinic_id: null,
        full_name: 'Rahul Verma',
        mobile_number: '+919876522222',
      },
    ],
    bookings: [
      {
        id: BOOKING_DONE,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_2,
        token_number: 1,
        booking_type: 'online',
        booking_status: 'completed',
        booked_at: '2026-12-07T04:00:00Z',
        booked_by_profile_id: PATIENT_USER_2,
      },
      {
        id: BOOKING_CANCELLED,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_1,
        token_number: 2,
        booking_type: 'online',
        booking_status: 'cancelled',
        booked_at: '2026-12-07T04:10:00Z',
        booked_by_profile_id: PATIENT_USER_1,
      },
      {
        id: BOOKING_SKIPPED,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_2,
        token_number: 3,
        booking_type: 'online',
        booking_status: 'skipped',
        booked_at: '2026-12-07T04:20:00Z',
        booked_by_profile_id: PATIENT_USER_2,
      },
      {
        id: BOOKING_CONSULTING,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_2,
        token_number: 4,
        booking_type: 'online',
        booking_status: 'consulting',
        booked_at: '2026-12-07T04:30:00Z',
        booked_by_profile_id: PATIENT_USER_2,
      },
      {
        id: BOOKING_P1_TARGET,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_1,
        token_number: 5,
        booking_type: 'online',
        booking_status: 'booked',
        booked_at: '2026-12-07T04:40:00Z',
        booked_by_profile_id: PATIENT_USER_1,
      },
      {
        id: BOOKING_P2,
        session_date_id: SESSION_DATE_1,
        patient_id: PATIENT_REC_2,
        token_number: 6,
        booking_type: 'online',
        booking_status: 'waiting',
        booked_at: '2026-12-07T04:50:00Z',
        booked_by_profile_id: PATIENT_USER_2,
      },
    ],
    queue_states: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        session_date_id: SESSION_DATE_1,
        current_token: 4,
        next_token: 7,
        updated_at: '2026-12-07T05:00:00Z',
      },
    ],
  }
}

function createFakePatientSupabase(options: {
  userId?: string | null
  role?: string
  state?: FakePatientDbState
}) {
  const db = options.state ?? createInitialDbState()

  const isClinicOwnerForSessionDate = (sessionDateId: string) => {
    const sd = db.session_dates.find((s) => s.id === sessionDateId)
    const ds = sd ? db.doctor_sessions.find((s) => s.id === sd.session_id) : undefined
    const doc = ds ? db.doctors.find((d) => d.id === ds.doctor_id) : undefined
    const clinic = doc ? db.clinics.find((c) => c.id === doc.clinic_id) : undefined
    return clinic?.owner_id === options.userId
  }

  return {
    auth: {
      async getUser() {
        if (!options.userId) {
          return { data: { user: null }, error: { message: 'Not authenticated' } }
        }
        return { data: { user: { id: options.userId } }, error: null }
      },
    },
    async rpc(fn: string, args?: Record<string, unknown>) {
      if (fn === 'get_public_doctors') {
        const docs = db.doctors
          .filter((d) => d.is_active === true)
          .map((d) => ({
            id: d.id,
            clinic_id: d.clinic_id,
            full_name: d.full_name,
            specialization: d.specialization,
            is_active: d.is_active,
          }))
        return { data: docs, error: null }
      }

      if (fn === 'get_patient_live_queue') {
        if (!options.userId) {
          return { data: null, error: { code: '42501', message: 'Authentication required' } }
        }
        const bookingId = args?.p_booking_id as string | undefined
        if (!bookingId) {
          return { data: null, error: { code: '22023', message: 'booking_id is required' } }
        }
        const booking = db.bookings.find((b) => b.id === bookingId)
        if (!booking) {
          return { data: null, error: { code: 'P0002', message: 'Booking not found' } }
        }
        const patient = db.patients.find((p) => p.id === booking.patient_id)
        if (!patient || patient.owner_profile_id !== options.userId) {
          return {
            data: null,
            error: { code: '42501', message: 'Not authorized to view this booking' },
          }
        }

        const sd = db.session_dates.find((s) => s.id === booking.session_date_id)!
        const ds = db.doctor_sessions.find((s) => s.id === sd.session_id)!
        const doc = db.doctors.find((d) => d.id === ds.doctor_id)!
        const clinic = db.clinics.find((c) => c.id === doc.clinic_id)!
        const qs = db.queue_states.find((q) => q.session_date_id === booking.session_date_id)

        const ahead =
          booking.booking_status === 'booked' || booking.booking_status === 'waiting'
            ? db.bookings.filter(
                (b2) =>
                  b2.session_date_id === booking.session_date_id &&
                  (b2.token_number as number) < (booking.token_number as number) &&
                  ['booked', 'waiting', 'consulting'].includes(String(b2.booking_status))
              ).length
            : 0

        return {
          data: [
            {
              booking_id: booking.id,
              patient_id: patient.id,
              patient_name: patient.full_name,
              session_date_id: booking.session_date_id,
              session_date: sd.session_date,
              session_name: ds.session_name,
              start_time: ds.start_time,
              end_time: ds.end_time,
              doctor_id: doc.id,
              doctor_name: doc.full_name,
              doctor_specialization: doc.specialization,
              clinic_id: clinic.id,
              clinic_name: clinic.clinic_name,
              token_number: booking.token_number,
              booking_type: booking.booking_type,
              booking_status: booking.booking_status,
              booked_at: booking.booked_at,
              current_token: (qs?.current_token as number | undefined) ?? 0,
              next_token: (qs?.next_token as number | undefined) ?? 1,
              patients_ahead: ahead,
              queue_updated_at: (qs?.updated_at as string | undefined) ?? null,
            },
          ],
          error: null,
        }
      }

      if (fn === 'cancel_booking') {
        if (!options.userId) {
          return { data: null, error: { code: '42501', message: 'Authentication required' } }
        }
        const bookingId = args?.p_booking_id as string | undefined
        const booking = db.bookings.find((b) => b.id === bookingId)
        if (!booking) {
          return { data: null, error: { code: 'P0002', message: 'Booking not found' } }
        }
        const patient = db.patients.find((p) => p.id === booking.patient_id)
        const isOwner = isClinicOwnerForSessionDate(String(booking.session_date_id))
        const isPatientOwner = patient?.owner_profile_id === options.userId
        if (!isOwner && !isPatientOwner && options.role !== 'super_admin') {
          return {
            data: null,
            error: { code: '42501', message: 'Not authorized to cancel this booking' },
          }
        }
        if (booking.booking_status === 'completed' || booking.booking_status === 'cancelled') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `Cannot cancel a booking with status "${booking.booking_status}"`,
            },
          }
        }
        if (!isOwner && options.role !== 'super_admin' && !['booked', 'waiting'].includes(String(booking.booking_status))) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Patients can only cancel booked or waiting tokens',
            },
          }
        }
        booking.booking_status = 'cancelled'
        return { data: { ...booking }, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = []
      const chain: Record<string, unknown> = {
        select() {
          return chain
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val)
          return chain
        },
        in(col: string, vals: unknown[]) {
          filters.push((row) => vals.includes(row[col]))
          return chain
        },
        order(col: string, opts?: { ascending?: boolean }) {
          void col
          void opts
          return chain
        },
        async single() {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Record<string, unknown>[]
          if (!rows || rows.length === 0) {
            return { data: null, error: { code: 'PGRST116', message: 'Not found' } }
          }
          return { data: rows[0], error: null }
        },
        async maybeSingle() {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Record<string, unknown>[]
          return { data: rows[0] ?? null, error: null }
        },
        then(
          onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return exec().then(onFulfilled, onRejected)
        },
      }

      async function exec(): Promise<{ data: unknown; error: unknown }> {
        if (!options.userId) return { data: [], error: null }
        if (table === 'profiles') {
          return {
            data: [{ id: options.userId, role: options.role ?? 'user' }],
            error: null,
          }
        }

        let source: Array<Record<string, unknown>> = []
        if (table === 'patients') {
          source = db.patients.filter(
            (p) =>
              p.owner_profile_id === options.userId ||
              options.role === 'super_admin' ||
              options.role === 'clinic_owner'
          )
        } else if (table === 'bookings') {
          source = db.bookings.filter((b) => {
            if (options.role === 'super_admin' || isClinicOwnerForSessionDate(String(b.session_date_id))) {
              return true
            }
            const p = db.patients.find((pat) => pat.id === b.patient_id)
            return p?.owner_profile_id === options.userId
          })
        } else if (table === 'doctors') {
          // Simulate public.doctors RLS: hidden from patients
          source =
            options.role === 'clinic_owner' || options.role === 'super_admin'
              ? db.doctors
              : []
        } else {
          source = (db[table as keyof FakePatientDbState] as Array<Record<string, unknown>>) ?? []
        }

        const matched = source.filter((row) => filters.every((fn) => fn(row)))
        return { data: matched, error: null }
      }

      return chain
    },
  } as unknown as Parameters<typeof resolveAuthenticatedActor>[0]
}

test('unauthenticated caller is rejected with 401 before patient booking queries', async () => {
  const supabase = createFakePatientSupabase({ userId: null })
  const actor = await resolveAuthenticatedActor(supabase)
  assert.equal(actor.ok, false)
  if (!actor.ok) assert.equal(actor.status, 401)
})

test('listMyBookings returns only authenticated patient bookings without other patients PII', async () => {
  const supabase = createFakePatientSupabase({
    userId: PATIENT_USER_1,
    role: 'user',
  })
  const actor = { userId: PATIENT_USER_1, role: 'user' as const }

  const allMine = await listMyBookings(supabase, actor)
  assert.equal(allMine.ok, true)
  if (!allMine.ok) return

  // Patient 1 has BOOKING_CANCELLED (token 2) and BOOKING_P1_TARGET (token 5), never Patient 2's rows
  assert.equal(allMine.data.length, 2)
  assert.ok(allMine.data.every((b) => b.patient_id === PATIENT_REC_1))
  assert.ok(allMine.data.every((b) => b.patient_name === 'Ananya Menon'))
  assert.equal(allMine.data[0].doctor_name, 'Dr. Meera Iyer')
  assert.equal(allMine.data[0].clinic_name, 'Kochi Heart Clinic')
  assert.equal(allMine.data[0].current_token, 4)

  // activeOnly excludes cancelled token 2 and keeps booked token 5
  const activeOnly = await listMyBookings(supabase, actor, { activeOnly: true })
  assert.equal(activeOnly.ok, true)
  if (!activeOnly.ok) return
  assert.equal(activeOnly.data.length, 1)
  assert.equal(activeOnly.data[0].booking_id, BOOKING_P1_TARGET)
  assert.equal(activeOnly.data[0].token_number, 5)
})

test('clinic owner calling listMyBookings only receives own patient bookings, not clinic patients', async () => {
  const supabase = createFakePatientSupabase({
    userId: OWNER_ID,
    role: 'clinic_owner',
  })
  const ownerActor = { userId: OWNER_ID, role: 'clinic_owner' as const }

  const res = await listMyBookings(supabase, ownerActor)
  assert.equal(res.ok, true)
  if (res.ok) assert.equal(res.data.length, 0)
})

test('getMyBookingLiveQueue enforces ownership, rejects invalid/missing IDs, and excludes inactive tokens from patients_ahead', async () => {
  const p1Client = createFakePatientSupabase({ userId: PATIENT_USER_1, role: 'user' })
  const p1Actor = { userId: PATIENT_USER_1, role: 'user' as const }

  // Valid booking: tokens 1(completed), 2(cancelled), 3(skipped) are excluded; token 4(consulting) counts -> ahead = 1
  const queueRes = await getMyBookingLiveQueue(p1Client, p1Actor, BOOKING_P1_TARGET)
  assert.equal(queueRes.ok, true)
  if (queueRes.ok) {
    assert.equal(queueRes.data.booking_id, BOOKING_P1_TARGET)
    assert.equal(queueRes.data.token_number, 5)
    assert.equal(queueRes.data.booking_status, 'booked')
    assert.equal(queueRes.data.current_token, 4)
    assert.equal(queueRes.data.next_token, 7)
    assert.equal(queueRes.data.patients_ahead, 1)
  }

  // Invalid UUID -> 400
  const invalidUuid = await getMyBookingLiveQueue(p1Client, p1Actor, 'bad-uuid')
  assert.equal(invalidUuid.ok, false)
  if (!invalidUuid.ok) assert.equal(invalidUuid.status, 400)

  // Nonexistent booking -> 404
  const missing = await getMyBookingLiveQueue(p1Client, p1Actor, MISSING_BOOKING_ID)
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.status, 404)

  // Cross-patient access blocked -> 403
  const p2Client = createFakePatientSupabase({ userId: PATIENT_USER_2, role: 'user' })
  const p2Actor = { userId: PATIENT_USER_2, role: 'user' as const }
  const crossPatient = await getMyBookingLiveQueue(p2Client, p2Actor, BOOKING_P1_TARGET)
  assert.equal(crossPatient.ok, false)
  if (!crossPatient.ok) assert.equal(crossPatient.status, 403)

  // Clinic owner blocked from reading another user's patient booking via patient RPC -> 403
  const ownerClient = createFakePatientSupabase({ userId: OWNER_ID, role: 'clinic_owner' })
  const ownerActor = { userId: OWNER_ID, role: 'clinic_owner' as const }
  const ownerDenied = await getMyBookingLiveQueue(ownerClient, ownerActor, BOOKING_P1_TARGET)
  assert.equal(ownerDenied.ok, false)
  if (!ownerDenied.ok) assert.equal(ownerDenied.status, 403)
})

test('cancelMyBooking cancels own active booking, enforces ownership, and blocks invalid/completed cancellations', async () => {
  const sharedState = createInitialDbState()
  const p1Client = createFakePatientSupabase({
    userId: PATIENT_USER_1,
    role: 'user',
    state: sharedState,
  })
  const p1Actor = { userId: PATIENT_USER_1, role: 'user' as const }

  // Invalid UUID -> 400
  const badUuid = await cancelMyBooking(p1Client, p1Actor, 'not-a-uuid')
  assert.equal(badUuid.ok, false)
  if (!badUuid.ok) assert.equal(badUuid.status, 400)

  // Missing booking -> 404
  const notFound = await cancelMyBooking(p1Client, p1Actor, MISSING_BOOKING_ID)
  assert.equal(notFound.ok, false)
  if (!notFound.ok) assert.equal(notFound.status, 404)

  // Cross-patient cancel blocked -> 403
  const p2Client = createFakePatientSupabase({
    userId: PATIENT_USER_2,
    role: 'user',
    state: sharedState,
  })
  const p2Actor = { userId: PATIENT_USER_2, role: 'user' as const }
  const crossCancel = await cancelMyBooking(p2Client, p2Actor, BOOKING_P1_TARGET)
  assert.equal(crossCancel.ok, false)
  if (!crossCancel.ok) assert.equal(crossCancel.status, 403)

  // Clinic owner cannot cancel another user's booking via /api/my/bookings/[bookingId]/cancel -> 403
  const ownerClient = createFakePatientSupabase({
    userId: OWNER_ID,
    role: 'clinic_owner',
    state: sharedState,
  })
  const ownerActor = { userId: OWNER_ID, role: 'clinic_owner' as const }
  const ownerCancel = await cancelMyBooking(ownerClient, ownerActor, BOOKING_P1_TARGET)
  assert.equal(ownerCancel.ok, false)
  if (!ownerCancel.ok) assert.equal(ownerCancel.status, 403)

  // Valid cancellation by Patient 1 -> 200
  const validCancel = await cancelMyBooking(p1Client, p1Actor, BOOKING_P1_TARGET)
  assert.equal(validCancel.ok, true)
  if (validCancel.ok) {
    assert.equal(validCancel.status, 200)
    assert.equal(validCancel.data.id, BOOKING_P1_TARGET)
    assert.equal(validCancel.data.booking_status, 'cancelled')
  }

  // Re-cancelling already cancelled booking -> 409 (P0001)
  const repeatCancel = await cancelMyBooking(p1Client, p1Actor, BOOKING_P1_TARGET)
  assert.equal(repeatCancel.ok, false)
  if (!repeatCancel.ok) assert.equal(repeatCancel.status, 409)

  // Cancelling completed booking -> 409 (P0001)
  const completedCancel = await cancelMyBooking(p2Client, p2Actor, BOOKING_DONE)
  assert.equal(completedCancel.ok, false)
  if (!completedCancel.ok) assert.equal(completedCancel.status, 409)
})

test('mapDatabaseError handles Postgres RPC domain codes and booking files contain no secrets', () => {
  assert.equal(mapDatabaseError({ code: 'P0002', message: 'Booking not found' }).status, 404)
  assert.equal(mapDatabaseError({ code: '22023', message: 'Invalid parameter' }).status, 400)
  assert.equal(mapDatabaseError({ code: 'P0001', message: 'State conflict' }).status, 409)

  const dirsToCheck = [
    path.resolve(process.cwd(), 'src/lib/bookings'),
    path.resolve(process.cwd(), 'src/app/api/my'),
  ]
  const files: string[] = []
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  for (const dir of dirsToCheck) walk(dir)
  assert.ok(files.length >= 5)

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    assert.equal(
      /service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/i.test(content),
      false,
      `Forbidden secret reference found in ${file}`
    )
  }
})
