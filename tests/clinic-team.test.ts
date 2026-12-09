import test from 'node:test'
import assert from 'node:assert/strict'

import {
  validateCreateDoctorSessionInput,
  validateCreateSessionDateInput,
  validateUpdateDoctorSessionInput,
} from '../src/lib/clinics/validation.ts'
import {
  callNextClinicToken,
  cancelClinicBooking,
  createClinicBooking,
  createClinicSession,
  createClinicSessionDate,
  deleteClinicSession,
  deleteClinicSessionDate,
  listClinicBookings,
  listClinicSessionDates,
  listClinicSessions,
  setClinicCurrentToken,
  updateClinicBookingStatus,
  updateClinicSession,
  updateClinicSessionDate,
} from '../src/lib/clinics/team.ts'
import type { AuthenticatedActor } from '../src/lib/clinics/service.ts'

const CLINIC_A = '11111111-1111-4111-8111-111111111111'
const CLINIC_B = '22222222-2222-4222-8222-222222222222'
const CLINIC_PENDING = '33333333-3333-4333-8333-333333333333'
const OWNER_A = '44444444-4444-4444-8444-444444444444'
const OWNER_B = '55555555-5555-4555-8555-555555555555'
const OWNER_PENDING = '66666666-6666-4666-8666-666666666666'
const DOCTOR_USER = '77777777-7777-4777-8777-777777777777'
const PATIENT_USER = '88888888-8888-4888-8888-888888888888'
const DOCTOR_ROW_A = '99999999-9999-4999-8999-999999999999'
const DOCTOR_ROW_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SESSION_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SESSION_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SESSION_DATE_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SESSION_DATE_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const FUTURE_DATE = '2999-01-05'

const ownerA: AuthenticatedActor = { userId: OWNER_A, role: 'clinic_owner' }
const ownerB: AuthenticatedActor = { userId: OWNER_B, role: 'clinic_owner' }
const pendingOwner: AuthenticatedActor = { userId: OWNER_PENDING, role: 'clinic_owner' }
const doctorActor: AuthenticatedActor = { userId: DOCTOR_USER, role: 'doctor' }
const patientActor: AuthenticatedActor = { userId: PATIENT_USER, role: 'user' }

type Row = Record<string, unknown>

interface FakeStores {
  profiles: Row[]
  clinics: Row[]
  doctors: Row[]
  doctor_sessions: Row[]
  session_dates: Row[]
  patients: Row[]
  bookings: Row[]
  queue_states: Row[]
}

function approvedClinic(id: string, ownerId: string, name: string): Row {
  return {
    id,
    clinic_name: name,
    owner_id: ownerId,
    phone_number: '+919000000000',
    email: 'a@clinic.test',
    address: '1 Street',
    city: 'City',
    state: 'State',
    is_active: true,
    approval_status: 'approved',
    rejection_reason: null,
    admin_mobile_number: '+919000000000',
    admin_otp_verified: true,
    otp_verified_at: '2026-01-01T00:00:00Z',
    created_at: '2026-01-01T00:00:00Z',
  }
}

function seedStores(): FakeStores {
  return {
    profiles: [
      { id: OWNER_A, role: 'clinic_owner' },
      { id: OWNER_B, role: 'clinic_owner' },
      { id: OWNER_PENDING, role: 'clinic_owner' },
      { id: DOCTOR_USER, role: 'doctor' },
      { id: PATIENT_USER, role: 'user' },
    ],
    clinics: [
      approvedClinic(CLINIC_A, OWNER_A, 'Clinic A'),
      approvedClinic(CLINIC_B, OWNER_B, 'Clinic B'),
      {
        ...approvedClinic(CLINIC_PENDING, OWNER_PENDING, 'Pending Clinic'),
        is_active: false,
        approval_status: 'pending',
        admin_otp_verified: false,
        otp_verified_at: null,
      },
    ],
    doctors: [
      {
        id: DOCTOR_ROW_A,
        clinic_id: CLINIC_A,
        profile_id: DOCTOR_USER,
        full_name: 'Dr A',
        specialization: 'Cardiology',
        phone_number: null,
        email: null,
        can_manage_queue: true,
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: DOCTOR_ROW_B,
        clinic_id: CLINIC_B,
        profile_id: null,
        full_name: 'Dr B',
        specialization: 'Dermatology',
        phone_number: null,
        email: null,
        can_manage_queue: true,
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
    doctor_sessions: [
      {
        id: SESSION_A,
        doctor_id: DOCTOR_ROW_A,
        session_name: 'Morning OPD',
        start_time: '09:00',
        end_time: '13:00',
        token_limit: 20,
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: SESSION_B,
        doctor_id: DOCTOR_ROW_B,
        session_name: 'Evening OPD',
        start_time: '17:00',
        end_time: '20:00',
        token_limit: 15,
        is_active: true,
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
    session_dates: [
      {
        id: SESSION_DATE_A,
        session_id: SESSION_A,
        session_date: FUTURE_DATE,
        token_limit: 20,
        is_enabled: true,
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: SESSION_DATE_B,
        session_id: SESSION_B,
        session_date: FUTURE_DATE,
        token_limit: 15,
        is_enabled: true,
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
    patients: [],
    bookings: [],
    queue_states: [
      { id: 'queue-a', session_date_id: SESSION_DATE_A, current_token: 0, next_token: 1 },
      { id: 'queue-b', session_date_id: SESSION_DATE_B, current_token: 0, next_token: 1 },
    ],
  }
}

let idSeq = 0
function nextId(): string {
  idSeq += 1
  return `f0000000-0000-4000-8000-${String(idSeq).padStart(12, '0')}`
}

function createFake(stores: FakeStores, callerId: string) {
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = []

  function callerIsClinicOwner(clinicId: string): boolean {
    return stores.clinics.some((c) => c.id === clinicId && c.owner_id === callerId)
  }
  function callerDoctorRow(doctorId: string) {
    return stores.doctors.find(
      (d) => d.id === doctorId && d.profile_id === callerId && d.is_active === true
    )
  }

  const fake = {
    rpcCalls,
    auth: {
      async getUser() {
        const profile = stores.profiles.find((p) => p.id === callerId)
        if (!profile) return { data: { user: null }, error: { message: 'no user' } }
        return { data: { user: { id: callerId } }, error: null }
      },
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcCalls.push({ fn, args })
      const role = stores.profiles.find((p) => p.id === callerId)?.role

      const resolveChain = (sessionDateId: string) => {
        const sd = stores.session_dates.find((d) => d.id === sessionDateId)
        if (!sd) return null
        const session = stores.doctor_sessions.find((s) => s.id === sd.session_id)
        if (!session) return null
        const doctor = stores.doctors.find((d) => d.id === session.doctor_id)
        if (!doctor) return null
        const clinic = stores.clinics.find((c) => c.id === doctor.clinic_id)
        return { sd, session, doctor, clinic }
      }
      const canWalkIn = (clinicId: string) =>
        role === 'super_admin' || callerIsClinicOwner(clinicId)
      const canQueue = (doctor: Row) =>
        role === 'super_admin' ||
        callerIsClinicOwner(doctor.clinic_id as string) ||
        Boolean(callerDoctorRow(doctor.id as string)?.can_manage_queue)

      if (fn === 'book_token') {
        const chain = resolveChain(args.p_session_date_id as string)
        if (!chain?.clinic) {
          return { data: null, error: { code: 'P0002', message: 'Session date not found' } }
        }
        const { sd, doctor, clinic } = chain
        if (
          sd.is_enabled !== true ||
          chain.session.is_active !== true ||
          doctor.is_active !== true ||
          clinic.is_active !== true ||
          clinic.approval_status !== 'approved'
        ) {
          return { data: null, error: { code: 'P0001', message: 'This session is currently unavailable for booking' } }
        }
        if (args.p_booking_type !== 'online' && !canWalkIn(clinic.id as string)) {
          return { data: null, error: { code: '42501', message: 'Not authorized to create walk_in bookings for this clinic' } }
        }
        const queue = stores.queue_states.find((q) => q.session_date_id === sd.id)
        const nextToken = (queue?.next_token as number) ?? 1
        if (nextToken > (sd.token_limit as number)) {
          return { data: null, error: { code: 'P0001', message: 'Token limit reached' } }
        }
        const dup = stores.bookings.some(
          (b) =>
            b.session_date_id === sd.id &&
            b.patient_id === args.p_patient_id &&
            b.booking_status !== 'cancelled'
        )
        if (dup) {
          return { data: null, error: { code: '23505', message: 'Patient already has an active booking' } }
        }
        const booking: Row = {
          id: nextId(),
          session_date_id: sd.id,
          patient_id: args.p_patient_id,
          token_number: nextToken,
          booking_type: args.p_booking_type,
          booking_status: 'booked',
          booked_at: '2026-01-01T00:00:00Z',
          booked_by_profile_id: callerId,
        }
        stores.bookings.push(booking)
        if (queue) queue.next_token = nextToken + 1
        return { data: booking, error: null }
      }

      if (fn === 'update_booking_status') {
        const booking = stores.bookings.find((b) => b.id === args.p_booking_id)
        if (!booking) return { data: null, error: { code: 'P0002', message: 'Booking not found' } }
        const chain = resolveChain(booking.session_date_id as string)
        if (!chain || !canQueue(chain.doctor)) {
          return { data: null, error: { code: '42501', message: 'Insufficient permissions to change booking status' } }
        }
        booking.booking_status = args.p_new_status
        if (args.p_new_status === 'consulting') {
          const queue = stores.queue_states.find((q) => q.session_date_id === booking.session_date_id)
          if (queue) queue.current_token = booking.token_number
        }
        return { data: { ...booking }, error: null }
      }

      if (fn === 'cancel_booking') {
        const booking = stores.bookings.find((b) => b.id === args.p_booking_id)
        if (!booking) return { data: null, error: { code: 'P0002', message: 'Booking not found' } }
        const chain = resolveChain(booking.session_date_id as string)
        if (!chain || !canQueue(chain.doctor)) {
          return { data: null, error: { code: '42501', message: 'Not authorized to cancel this booking' } }
        }
        if (booking.booking_status === 'completed' || booking.booking_status === 'cancelled') {
          return { data: null, error: { code: 'P0001', message: 'Cannot cancel a completed booking' } }
        }
        booking.booking_status = 'cancelled'
        return { data: { ...booking }, error: null }
      }

      if (fn === 'call_next_token') {
        const chain = resolveChain(args.p_session_date_id as string)
        if (!chain || !canQueue(chain.doctor)) {
          return { data: null, error: { code: '42501', message: 'Insufficient permissions to manage this queue' } }
        }
        for (const b of stores.bookings) {
          if (b.session_date_id === args.p_session_date_id && b.booking_status === 'consulting') {
            b.booking_status = 'completed'
          }
        }
        const next = stores.bookings
          .filter((b) => b.session_date_id === args.p_session_date_id && (b.booking_status === 'waiting' || b.booking_status === 'booked'))
          .sort((a, b) => (a.token_number as number) - (b.token_number as number))[0]
        if (!next) {
          return { data: null, error: { code: 'P0001', message: 'No waiting or booked tokens remaining in queue' } }
        }
        next.booking_status = 'consulting'
        const queue = stores.queue_states.find((q) => q.session_date_id === args.p_session_date_id)
        if (queue) queue.current_token = next.token_number
        return { data: queue ?? null, error: null }
      }

      if (fn === 'set_current_token') {
        const chain = resolveChain(args.p_session_date_id as string)
        if (!chain || !canQueue(chain.doctor)) {
          return { data: null, error: { code: '42501', message: 'Insufficient permissions to manage this queue' } }
        }
        let queue = stores.queue_states.find((q) => q.session_date_id === args.p_session_date_id)
        if (!queue) {
          queue = { id: nextId(), session_date_id: args.p_session_date_id, current_token: 0, next_token: 1 }
          stores.queue_states.push(queue)
        }
        queue.current_token = args.p_current_token
        return { data: queue, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
    from(table: keyof FakeStores) {
      const store = stores[table]
      const filters: Array<(row: Row) => boolean> = []
      let mode: 'select' | 'insert' | 'update' | 'delete' = 'select'
      let payload: unknown = null
      let limitN: number | null = null
      let orderSpec: { col: string; ascending: boolean } | null = null

      const chain: Record<string, unknown> = {
        select: () => chain,
        insert: (p: unknown) => {
          mode = 'insert'
          payload = p
          return chain
        },
        update: (p: unknown) => {
          mode = 'update'
          payload = p
          return chain
        },
        delete: () => {
          mode = 'delete'
          return chain
        },
        eq: (col: string, val: unknown) => {
          filters.push((row) => row[col] === val)
          return chain
        },
        neq: (col: string, val: unknown) => {
          filters.push((row) => row[col] !== val)
          return chain
        },
        in: (col: string, vals: unknown[]) => {
          filters.push((row) => vals.includes(row[col]))
          return chain
        },
        gte: (col: string, val: unknown) => {
          filters.push((row) => String(row[col]) >= String(val))
          return chain
        },
        lte: (col: string, val: unknown) => {
          filters.push((row) => String(row[col]) <= String(val))
          return chain
        },
        order: (col: string, opts?: { ascending?: boolean }) => {
          orderSpec = { col, ascending: opts?.ascending !== false }
          return chain
        },
        limit: (n: number) => {
          limitN = n
          return chain
        },
        single: async () => {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Row[]
          if (!rows || rows.length === 0) {
            return { data: null, error: { code: 'PGRST116', message: 'Not found' } }
          }
          return { data: rows[0], error: null }
        },
        maybeSingle: async () => {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Row[]
          return { data: rows?.[0] ?? null, error: null }
        },
        then: (
          onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => exec().then(onFulfilled, onRejected),
      }

      async function exec(): Promise<{ data: unknown; error: unknown }> {
        if (mode === 'insert') {
          const items = (Array.isArray(payload) ? payload : [payload]) as Row[]
          const inserted = items.map((item) => {
            const rec: Row = {
              id: nextId(),
              created_at: '2026-01-01T00:00:00Z',
              ...item,
            }
            if (table === 'doctor_sessions' && rec.is_active === undefined) rec.is_active = true
            if (table === 'session_dates' && rec.is_enabled === undefined) rec.is_enabled = true
            store.push(rec)
            return { ...rec }
          })
          return { data: inserted, error: null }
        }
        const matchedIdx = store
          .map((row, idx) => ({ row, idx }))
          .filter(({ row }) => filters.every((fn) => fn(row)))

        if (mode === 'delete') {
          const idxSet = new Set(matchedIdx.map((m) => m.idx))
          for (let i = store.length - 1; i >= 0; i -= 1) {
            if (idxSet.has(i)) store.splice(i, 1)
          }
          return { data: matchedIdx.map((m) => ({ ...m.row })), error: null }
        }
        if (mode === 'update') {
          const patch = payload as Row
          const updated = matchedIdx.map(({ row }) => {
            Object.assign(row, patch)
            return { ...row }
          })
          return { data: updated, error: null }
        }
        let rows = matchedIdx.map((m) => ({ ...m.row }))
        if (orderSpec) {
          const { col, ascending } = orderSpec
          rows.sort((a, b) => {
            const cmp = String(a[col] ?? '').localeCompare(String(b[col] ?? ''))
            return ascending ? cmp : -cmp
          })
        }
        if (limitN !== null) rows = rows.slice(0, limitN)
        return { data: rows, error: null }
      }

      return chain
    },
  }
  return fake
}

test('session validation rejects end<=start, bad limits, past/invalid dates', () => {
  const badTime = validateCreateDoctorSessionInput({
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Evening OPD',
    start_time: '18:00',
    end_time: '17:00',
    token_limit: 10,
  })
  assert.equal(badTime.ok, false)

  const badLimit = validateCreateDoctorSessionInput({
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Evening OPD',
    start_time: '17:00',
    end_time: '20:00',
    token_limit: 0,
  })
  assert.equal(badLimit.ok, false)

  const good = validateCreateDoctorSessionInput({
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Evening OPD',
    start_time: '17:00',
    end_time: '20:00',
    token_limit: 15,
  })
  assert.equal(good.ok, true)

  const past = validateCreateSessionDateInput({
    session_id: SESSION_A,
    session_date: '2020-01-01',
  })
  assert.equal(past.ok, false)

  const invalidDate = validateCreateSessionDateInput({
    session_id: SESSION_A,
    session_date: '2999-02-30',
  })
  assert.equal(invalidDate.ok, false)

  const future = validateCreateSessionDateInput({
    session_id: SESSION_A,
    session_date: FUTURE_DATE,
  })
  assert.equal(future.ok, true)

  const noFields = validateUpdateDoctorSessionInput({})
  assert.equal(noFields.ok, false)
})

test('owner can create/list/update sessions; cross-clinic and unapproved access denied', async () => {
  const stores = seedStores()
  const client = createFake(stores, OWNER_A) as never

  const created = await createClinicSession(client, ownerA, CLINIC_A, {
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Evening OPD',
    start_time: '17:00',
    end_time: '20:00',
    token_limit: 15,
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    assert.equal(created.data.session_name, 'Evening OPD')
    assert.equal(created.data.token_limit, 15)
  }

  const listed = await listClinicSessions(client, ownerA, CLINIC_A)
  assert.equal(listed.ok, true)
  if (listed.ok) assert.equal(listed.data.length, 2)

  // Cross-clinic: owner B cannot create a session for clinic A's doctor.
  const cross = await createClinicSession(client, ownerB, CLINIC_A, {
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Intruder OPD',
    start_time: '21:00',
    end_time: '22:00',
    token_limit: 5,
  })
  assert.equal(cross.ok, false)
  if (!cross.ok) assert.equal(cross.status, 404)

  // Owner B targeting own clinic but a doctor from clinic A -> 404.
  const wrongDoctor = await createClinicSession(client, ownerB, CLINIC_B, {
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Wrong OPD',
    start_time: '21:00',
    end_time: '22:00',
    token_limit: 5,
  })
  assert.equal(wrongDoctor.ok, false)
  if (!wrongDoctor.ok) assert.equal(wrongDoctor.status, 404)

  // Pending clinic owner cannot mutate sessions.
  const pending = await createClinicSession(client, pendingOwner, CLINIC_PENDING, {
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Pending OPD',
    start_time: '21:00',
    end_time: '22:00',
    token_limit: 5,
  })
  assert.equal(pending.ok, false)
  if (!pending.ok) assert.equal(pending.status, 403)

  // Doctor cannot create sessions.
  const byDoctor = await createClinicSession(client, doctorActor, CLINIC_A, {
    doctor_id: DOCTOR_ROW_A,
    session_name: 'Doctor OPD',
    start_time: '21:00',
    end_time: '22:00',
    token_limit: 5,
  })
  assert.equal(byDoctor.ok, false)
  if (!byDoctor.ok) assert.equal(byDoctor.status, 403)

  // Update: cross-field time check + success + cross-clinic denial.
  const badUpdate = await updateClinicSession(client, ownerA, CLINIC_A, SESSION_A, {
    end_time: '08:00',
  })
  assert.equal(badUpdate.ok, false)
  if (!badUpdate.ok) assert.equal(badUpdate.status, 400)

  const updated = await updateClinicSession(client, ownerA, CLINIC_A, SESSION_A, {
    token_limit: 25,
  })
  assert.equal(updated.ok, true)
  if (updated.ok) assert.equal(updated.data.token_limit, 25)

  const crossUpdate = await updateClinicSession(client, ownerB, CLINIC_B, SESSION_A, {
    token_limit: 1,
  })
  assert.equal(crossUpdate.ok, false)
  if (!crossUpdate.ok) assert.equal(crossUpdate.status, 404)
})

test('session dates: create with session default limit, duplicate 409, delete guards', async () => {
  const stores = seedStores()
  const client = createFake(stores, OWNER_A) as never
  const newDate = '2999-01-06'

  const created = await createClinicSessionDate(client, ownerA, CLINIC_A, {
    session_id: SESSION_A,
    session_date: newDate,
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    assert.equal(created.data.token_limit, 20)
    assert.equal(created.data.is_enabled, true)
  }

  const dup = await createClinicSessionDate(client, ownerA, CLINIC_A, {
    session_id: SESSION_A,
    session_date: newDate,
  })
  assert.equal(dup.ok, false)
  if (!dup.ok) assert.equal(dup.status, 409)

  const cross = await createClinicSessionDate(client, ownerA, CLINIC_A, {
    session_id: SESSION_B,
    session_date: newDate,
  })
  assert.equal(cross.ok, false)
  if (!cross.ok) assert.equal(cross.status, 404)

  const dates = await listClinicSessionDates(client, ownerA, CLINIC_A, {
    sessionId: SESSION_A,
  })
  assert.equal(dates.ok, true)
  if (dates.ok) assert.equal(dates.data.length, 2)

  const toggled = await updateClinicSessionDate(client, ownerA, CLINIC_A, SESSION_DATE_A, {
    is_enabled: false,
  })
  assert.equal(toggled.ok, true)
  if (toggled.ok) assert.equal(toggled.data.is_enabled, false)

  // Session with dates cannot be deleted.
  const delSession = await deleteClinicSession(client, ownerA, CLINIC_A, SESSION_A)
  assert.equal(delSession.ok, false)
  if (!delSession.ok) assert.equal(delSession.status, 409)

  // Clean date can be deleted; session then deletable.
  if (created.ok) {
    const delDate = await deleteClinicSessionDate(client, ownerA, CLINIC_A, created.data.id)
    assert.equal(delDate.ok, true)
  }
})

test('walk-in booking creates patient via book_token; cross-clinic session date denied', async () => {
  const stores = seedStores()
  const client = createFake(stores, OWNER_A) as never

  const created = await createClinicBooking(client, ownerA, CLINIC_A, {
    session_date_id: SESSION_DATE_A,
    booking_type: 'walk_in',
    patient: { full_name: 'Walk In One', mobile_number: '+919000000001', gender: 'Female' },
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    assert.equal(created.data.token_number, 1)
    assert.equal(created.data.booking_type, 'walk_in')
    assert.equal(created.data.doctor_name, 'Dr A')
    assert.equal(created.data.session_name, 'Morning OPD')
  }
  assert.equal(stores.patients.length, 1)
  assert.equal(stores.patients[0].clinic_id, CLINIC_A)
  assert.equal(stores.bookings.length, 1)

  // Phone booking for the same patient (existing patient_id path).
  const patientId = stores.patients[0].id as string
  const second = await createClinicBooking(client, ownerA, CLINIC_A, {
    session_date_id: SESSION_DATE_A,
    booking_type: 'phone',
    patient_id: patientId,
  })
  assert.equal(second.ok, false) // duplicate active booking for same session date

  // Cross-clinic: owner A cannot book into clinic B's session date.
  const cross = await createClinicBooking(client, ownerA, CLINIC_A, {
    session_date_id: SESSION_DATE_B,
    booking_type: 'walk_in',
    patient: { full_name: 'Intruder', mobile_number: '+919000000002' },
  })
  assert.equal(cross.ok, false)
  if (!cross.ok) assert.equal(cross.status, 404)
  assert.equal(stores.patients.length, 1) // no patient created for denied request

  // Doctor cannot create walk-in bookings (RPC restricts to owner/super_admin).
  const byDoctor = await createClinicBooking(client, doctorActor, CLINIC_A, {
    session_date_id: SESSION_DATE_A,
    booking_type: 'walk_in',
    patient: { full_name: 'Doctor Book', mobile_number: '+919000000003' },
  })
  assert.equal(byDoctor.ok, false)
  if (!byDoctor.ok) assert.equal(byDoctor.status, 403)
})

test('clinic bookings list is clinic-scoped; queue ops delegate to RPCs with clinic checks', async () => {
  const stores = seedStores()
  const clientA = createFake(stores, OWNER_A) as never
  const clientB = createFake(stores, OWNER_B) as never

  stores.bookings.push(
    {
      id: 'booking-a-1',
      session_date_id: SESSION_DATE_A,
      patient_id: 'patient-a',
      token_number: 1,
      booking_type: 'online',
      booking_status: 'booked',
      booked_at: '2026-01-01T09:00:00Z',
      booked_by_profile_id: PATIENT_USER,
    },
    {
      id: 'booking-a-2',
      session_date_id: SESSION_DATE_A,
      patient_id: 'patient-a2',
      token_number: 2,
      booking_type: 'walk_in',
      booking_status: 'waiting',
      booked_at: '2026-01-01T09:05:00Z',
      booked_by_profile_id: OWNER_A,
    },
    {
      id: 'booking-b-1',
      session_date_id: SESSION_DATE_B,
      patient_id: 'patient-b',
      token_number: 1,
      booking_type: 'online',
      booking_status: 'booked',
      booked_at: '2026-01-01T09:00:00Z',
      booked_by_profile_id: PATIENT_USER,
    }
  )
  stores.patients.push(
    { id: 'patient-a', clinic_id: null, owner_profile_id: PATIENT_USER, full_name: 'Patient A', mobile_number: '+919111111111' },
    { id: 'patient-a2', clinic_id: CLINIC_A, owner_profile_id: null, full_name: 'Walkin A2', mobile_number: '+919222222222' },
    { id: 'patient-b', clinic_id: null, owner_profile_id: PATIENT_USER, full_name: 'Patient B', mobile_number: '+919333333333' }
  )

  const listA = await listClinicBookings(clientA, ownerA, CLINIC_A)
  assert.equal(listA.ok, true)
  if (listA.ok) {
    assert.equal(listA.data.length, 2)
    assert.ok(listA.data.every((b) => b.doctor_id === DOCTOR_ROW_A))
    const named = listA.data.find((b) => b.id === 'booking-a-1')
    assert.equal(named?.patient_name, 'Patient A')
  }

  const listByOtherOwner = await listClinicBookings(clientB, ownerB, CLINIC_A)
  assert.equal(listByOtherOwner.ok, false)
  if (!listByOtherOwner.ok) assert.equal(listByOtherOwner.status, 404)

  const listByPatient = await listClinicBookings(clientA, patientActor, CLINIC_A)
  assert.equal(listByPatient.ok, false)
  if (!listByPatient.ok) assert.equal(listByPatient.status, 403)

  // Status update on own booking works, cross-clinic denied.
  const updated = await updateClinicBookingStatus(clientA, ownerA, CLINIC_A, 'booking-a-1', 'waiting')
  assert.equal(updated.ok, true)

  const crossUpdate = await updateClinicBookingStatus(clientB, ownerB, CLINIC_B, 'booking-a-1', 'waiting')
  assert.equal(crossUpdate.ok, false)

  const invalidStatusTarget = await updateClinicBookingStatus(
    clientA,
    ownerA,
    CLINIC_A,
    'booking-b-1',
    'waiting'
  )
  assert.equal(invalidStatusTarget.ok, false)
  if (!invalidStatusTarget.ok) assert.equal(invalidStatusTarget.status, 404)

  // Call next advances token 1 (booked -> waiting -> consulting path via RPC fake).
  const callNext = await callNextClinicToken(clientA, ownerA, CLINIC_A, SESSION_DATE_A)
  assert.equal(callNext.ok, true)
  const booking1 = stores.bookings.find((b) => b.id === 'booking-a-1')
  assert.equal(booking1?.booking_status, 'consulting')

  // Cross-clinic call-next denied.
  const crossCallNext = await callNextClinicToken(clientA, ownerA, CLINIC_A, SESSION_DATE_B)
  assert.equal(crossCallNext.ok, false)
  if (!crossCallNext.ok) assert.equal(crossCallNext.status, 404)

  // Set-current delegates.
  const setCurrent = await setClinicCurrentToken(clientA, ownerA, CLINIC_A, SESSION_DATE_A, 2)
  assert.equal(setCurrent.ok, true)

  // Cancel via RPC.
  const cancelled = await cancelClinicBooking(clientA, ownerA, CLINIC_A, 'booking-a-2')
  assert.equal(cancelled.ok, true)
  if (cancelled.ok) assert.equal(cancelled.data.booking_status, 'cancelled')

  // Doctor (own sessions, can_manage_queue) can advance queue.
  const doctorClient = createFake(stores, DOCTOR_USER) as never
  const statusByDoctor = await updateClinicBookingStatus(
    doctorClient,
    doctorActor,
    CLINIC_A,
    'booking-b-1',
    'waiting'
  )
  assert.equal(statusByDoctor.ok, false) // booking belongs to clinic B

  // Session date with bookings cannot be deleted.
  const delDate = await deleteClinicSessionDate(clientA, ownerA, CLINIC_A, SESSION_DATE_A)
  assert.equal(delDate.ok, false)
  if (!delDate.ok) assert.equal(delDate.status, 409)
})
