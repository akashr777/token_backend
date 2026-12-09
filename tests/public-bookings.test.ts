import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  createPublicGuestBooking,
  getPublicGuestBookingQueue,
  validatePublicGuestBookingInput,
} from '../src/lib/bookings/public-guest.ts'
import { checkRateLimit, resetRateLimiterForTests } from '../src/lib/http/rate-limit.ts'

const SESSION_DATE_ACTIVE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SESSION_DATE_INACTIVE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SESSION_DATE_MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function createFakePublicBookingSupabase(options?: { tokenLimit?: number }) {
  const tokenLimit = options?.tokenLimit ?? 10
  const sessionDates = new Map<
    string,
    { isEnabled: boolean; sessionActive: boolean; doctorActive: boolean; clinicActive: boolean; tokenLimit: number }
  >([
    [
      SESSION_DATE_ACTIVE,
      { isEnabled: true, sessionActive: true, doctorActive: true, clinicActive: true, tokenLimit },
    ],
    [
      SESSION_DATE_INACTIVE,
      { isEnabled: false, sessionActive: true, doctorActive: true, clinicActive: true, tokenLimit },
    ],
  ])

  const queueStates = new Map<string, { current_token: number; next_token: number }>([
    [SESSION_DATE_ACTIVE, { current_token: 0, next_token: 1 }],
  ])

  const patients: Array<{
    id: string
    full_name: string
    mobile_number: string
    gender: string
    clinic_id: string | null
  }> = []

  const bookings: Array<{
    id: string
    session_date_id: string
    patient_id: string
    token_number: number
    booking_status: string
    booked_at: string
    status_token: string
  }> = []

  const digits = (p: string) => {
    const d = p.replace(/\D/g, '')
    return d.length === 10 ? `91${d}` : d
  }

  return {
    state: { patients, bookings, queueStates },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'book_guest_token') {
        const sessionDateId = String(args.p_session_date_id ?? '')
        const name = String(args.p_patient_name ?? '').trim()
        const phone = String(args.p_patient_phone ?? '').trim()
        const gender = String(args.p_patient_gender ?? '')

        const sd = sessionDates.get(sessionDateId)
        if (!sd) {
          return { data: null, error: { code: 'P0002', message: 'Session date not found.' } }
        }
        if (!sd.isEnabled || !sd.sessionActive || !sd.doctorActive || !sd.clinicActive) {
          return {
            data: null,
            error: { code: 'P0001', message: 'This session is currently unavailable for booking.' },
          }
        }

        const q = queueStates.get(sessionDateId) ?? { current_token: 0, next_token: 1 }
        if (q.next_token > sd.tokenLimit) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `Token limit (${sd.tokenLimit}) reached for this session date.`,
            },
          }
        }

        const phoneDigits = digits(phone)
        let patient = patients.find(
          (p) =>
            p.clinic_id === null &&
            p.full_name.toLowerCase() === name.toLowerCase() &&
            digits(p.mobile_number) === phoneDigits
        )
        if (!patient) {
          patient = {
            id: `pat-${patients.length + 1}`,
            full_name: name,
            mobile_number: phone,
            gender,
            clinic_id: null,
          }
          patients.push(patient)
        }

        const duplicate = bookings.find(
          (b) =>
            b.session_date_id === sessionDateId &&
            b.patient_id === patient!.id &&
            b.booking_status !== 'cancelled'
        )
        if (duplicate) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'Patient already has an active booking for this session date',
            },
          }
        }

        const activeForPhone = bookings.filter((b) => {
          if (b.session_date_id !== sessionDateId || b.booking_status === 'cancelled') return false
          const p = patients.find((pat) => pat.id === b.patient_id)
          return Boolean(p && digits(p.mobile_number) === phoneDigits)
        }).length

        if (activeForPhone >= 5) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message:
                'Booking limit reached for this mobile number in this session (max 5 active tokens).',
            },
          }
        }

        const booking = {
          id: `00000000-0000-4000-8000-${String(bookings.length + 1).padStart(12, '0')}`,
          session_date_id: sessionDateId,
          patient_id: patient.id,
          token_number: q.next_token,
          booking_status: 'booked',
          booked_at: `2026-12-09T10:15:0${bookings.length}.000Z`,
          status_token: `tok-${bookings.length + 1}-secret`,
        }
        bookings.push(booking)
        q.next_token += 1
        queueStates.set(sessionDateId, q)

        return {
          data: [
            {
              booking_id: booking.id,
              token_number: booking.token_number,
              booked_at: booking.booked_at,
              status_token: booking.status_token,
              patient_id: patient.id,
            },
          ],
          error: null,
        }
      }

      if (fn === 'get_guest_booking_queue') {
        const bookingId = String(args.p_booking_id ?? '')
        const phone = typeof args.p_patient_phone === 'string' ? args.p_patient_phone : null
        const token = typeof args.p_status_token === 'string' ? args.p_status_token : null

        const booking = bookings.find((b) => b.id === bookingId)
        if (!booking) {
          return {
            data: null,
            error: { code: '42501', message: 'Not authorized to view this booking.' },
          }
        }
        const patient = patients.find((p) => p.id === booking.patient_id)!
        const tokenOk = Boolean(token && token === booking.status_token)
        const phoneOk = Boolean(phone && digits(phone) === digits(patient.mobile_number))
        if (!tokenOk && !phoneOk) {
          return {
            data: null,
            error: { code: '42501', message: 'Not authorized to view this booking.' },
          }
        }

        const q = queueStates.get(booking.session_date_id) ?? { current_token: 0, next_token: 1 }
        const ahead = bookings.filter(
          (b) =>
            b.session_date_id === booking.session_date_id &&
            b.token_number < booking.token_number &&
            ['booked', 'waiting', 'consulting'].includes(b.booking_status)
        ).length

        return {
          data: [
            {
              booking_id: booking.id,
              patient_name: patient.full_name,
              token_number: booking.token_number,
              booking_status: booking.booking_status,
              booked_at: booking.booked_at,
              session_date_id: booking.session_date_id,
              session_date: '2026-12-09',
              session_name: 'Morning OPD',
              start_time: '09:00',
              end_time: '13:00',
              doctor_name: 'Dr. Meera Iyer',
              doctor_specialization: 'Cardiology',
              clinic_id: 'clinic-1',
              clinic_name: 'Horizon Clinic',
              current_token: q.current_token,
              next_token: q.next_token,
              patients_ahead: ahead,
              queue_updated_at: booking.booked_at,
            },
          ],
          error: null,
        }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as Parameters<typeof createPublicGuestBooking>[0] & {
    state: { patients: typeof patients; bookings: typeof bookings; queueStates: typeof queueStates }
  }
}

test('validatePublicGuestBookingInput normalizes phone/gender and rejects invalid fields with 400', () => {
  const validSelf = validatePublicGuestBookingInput({
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: '  Ananya Nair ',
    patient_phone: '9746843149',
    patient_gender: 'female',
    booking_for: 'self',
  })
  assert.equal(validSelf.ok, true)
  if (validSelf.ok) {
    assert.equal(validSelf.data.patient_name, 'Ananya Nair')
    assert.equal(validSelf.data.patient_phone, '+919746843149')
    assert.equal(validSelf.data.patient_gender, 'Female')
    assert.equal(validSelf.data.booking_for, 'self')
  }

  const invalid = validatePublicGuestBookingInput({
    session_date_id: 'bad-id',
    patient_name: 'A',
    patient_phone: '123',
    patient_gender: 'Invalid',
    booking_for: 'friend',
  })
  assert.equal(invalid.ok, false)
  if (!invalid.ok) {
    assert.ok(invalid.errors.session_date_id)
    assert.ok(invalid.errors.patient_name)
    assert.ok(invalid.errors.patient_phone)
    assert.ok(invalid.errors.patient_gender)
    assert.ok(invalid.errors.booking_for)
  }
})

test('createPublicGuestBooking supports Myself + Family under same mobile, blocks duplicates, full sessions, and flood caps', async () => {
  const supabase = createFakePublicBookingSupabase({ tokenLimit: 6 })

  // 1. Self booking
  const first = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'Ananya Nair',
    patient_phone: '+919746843149',
    patient_gender: 'Female',
    booking_for: 'self',
  })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.status, 201)
  assert.equal(first.data.tokenNumber, 1)
  assert.ok(first.data.bookingId)
  assert.ok(first.data.statusToken)

  // 2. Different family member on same mobile number succeeds with token #2
  const second = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'Rohan Nair',
    patient_phone: '+919746843149',
    patient_gender: 'Male',
    booking_for: 'other',
  })
  assert.equal(second.ok, true)
  if (!second.ok) return
  assert.equal(second.data.tokenNumber, 2)

  // 3. Duplicate booking for exact same patient (case-insensitive) -> 409
  const duplicate = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'ananya nair',
    patient_phone: '+919746843149',
    patient_gender: 'Female',
    booking_for: 'self',
  })
  assert.equal(duplicate.ok, false)
  if (!duplicate.ok) {
    assert.equal(duplicate.status, 409)
    assert.match(duplicate.message, /already has an active booking/i)
  }

  // 4. Per-mobile cap (max 5 active guest tokens per session date) -> 429 on 6th family member
  for (const name of ['Meera Nair', 'Arjun Nair', 'Kavya Nair']) {
    const next = await createPublicGuestBooking(supabase, {
      session_date_id: SESSION_DATE_ACTIVE,
      patient_name: name,
      patient_phone: '+919746843149',
      patient_gender: 'Other',
      booking_for: 'other',
    })
    assert.equal(next.ok, true)
  }

  const capped = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'Sixth Relative',
    patient_phone: '+919746843149',
    patient_gender: 'Other',
    booking_for: 'other',
  })
  assert.equal(capped.ok, false)
  if (!capped.ok) assert.equal(capped.status, 429)

  // 5. Different phone takes token #6 (fills limit=6), then next caller gets 409 session full
  const sixthOverall = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'Vikram Menon',
    patient_phone: '+919845001122',
    patient_gender: 'Male',
    booking_for: 'self',
  })
  assert.equal(sixthOverall.ok, true)
  if (sixthOverall.ok) assert.equal(sixthOverall.data.tokenNumber, 6)

  const full = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_ACTIVE,
    patient_name: 'Late Patient',
    patient_phone: '+919845001123',
    patient_gender: 'Female',
    booking_for: 'self',
  })
  assert.equal(full.ok, false)
  if (!full.ok) assert.equal(full.status, 409)

  // 6. Missing / inactive sessions
  const missing = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_MISSING,
    patient_name: 'Ananya Nair',
    patient_phone: '+919746843149',
    patient_gender: 'Female',
    booking_for: 'self',
  })
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.status, 404)

  const inactive = await createPublicGuestBooking(supabase, {
    session_date_id: SESSION_DATE_INACTIVE,
    patient_name: 'Ananya Nair',
    patient_phone: '+919746843149',
    patient_gender: 'Female',
    booking_for: 'self',
  })
  assert.equal(inactive.ok, false)
  if (!inactive.ok) assert.equal(inactive.status, 409)

  // 7. Guest live queue lookup authorized by statusToken or matching phone, blocked otherwise
  const deniedNoAuth = await getPublicGuestBookingQueue(supabase, second.data.bookingId, {})
  assert.equal(deniedNoAuth.ok, false)
  if (!deniedNoAuth.ok) assert.equal(deniedNoAuth.status, 401)

  const deniedWrongPhone = await getPublicGuestBookingQueue(supabase, second.data.bookingId, {
    phone: '+919999999999',
  })
  assert.equal(deniedWrongPhone.ok, false)
  if (!deniedWrongPhone.ok) assert.equal(deniedWrongPhone.status, 403)

  const allowedByToken = await getPublicGuestBookingQueue(supabase, second.data.bookingId, {
    statusToken: second.data.statusToken,
  })
  assert.equal(allowedByToken.ok, true)
  if (allowedByToken.ok) {
    assert.equal(allowedByToken.data.token_number, 2)
    assert.equal(allowedByToken.data.patients_ahead, 1)
  }

  const allowedByPhone = await getPublicGuestBookingQueue(supabase, second.data.bookingId, {
    phone: '9746843149',
  })
  assert.equal(allowedByPhone.ok, true)
  if (allowedByPhone.ok) {
    assert.equal(allowedByPhone.data.patient_name, 'Rohan Nair')
  }
})

test('public booking rate limiter, migration 022 security, and secret guards hold', () => {
  resetRateLimiterForTests()
  const key = 'public-booking:ip:127.0.0.1'
  for (let i = 0; i < 15; i += 1) {
    assert.equal(
      checkRateLimit(key, { maxRequests: 15, windowMs: 60_000 }).allowed,
      true
    )
  }
  const blocked = checkRateLimit(key, { maxRequests: 15, windowMs: 60_000 })
  assert.equal(blocked.allowed, false)
  resetRateLimiterForTests()

  const migration = fs.readFileSync(
    path.join(process.cwd(), 'supabase', 'migrations', '022_public_guest_bookings.sql'),
    'utf8'
  )
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.book_guest_token/)
  assert.match(migration, /SECURITY DEFINER/)
  assert.match(migration, /SET search_path = ''/)
  assert.match(migration, /FOR UPDATE/)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.book_guest_token/)
  assert.match(migration, /link_guest_patients_for_verified_user/)

  for (const rel of [
    'src/lib/bookings/public-guest.ts',
    'src/app/api/public/bookings/route.ts',
    'src/app/api/public/bookings/[bookingId]/queue/route.ts',
  ]) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.equal(/service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/i.test(content), false)
  }
})
