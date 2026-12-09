import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'

import { listMyClinicApplications } from '../src/lib/clinics/service.ts'
import {
  getGuestClinicApplicationStatus,
  submitAuthenticatedClinicApplication,
} from '../src/lib/clinics/applications.ts'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const USER_C = '33333333-3333-4333-8333-333333333333'
const ADMIN_ID = '99999999-9999-4999-8999-999999999999'

const APP_OWNED_BY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const APP_CLAIMED_BY_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const APP_PHONE_MATCH_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const APP_PHONE_MATCH_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const APP_OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function appRow(
  id: string,
  overrides: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    clinic_name: `Clinic ${id.slice(0, 4)}`,
    clinic_type: null,
    registration_number: null,
    phone_number: '+910000000000',
    clinic_email: null,
    address: null,
    city: null,
    state: null,
    postal_code: null,
    opening_time: null,
    closing_time: null,
    avg_consultation_minutes: 12,
    walkin_enabled: true,
    admin_full_name: 'Applicant',
    admin_mobile_number: '+919777777777',
    admin_email: null,
    status: 'pending',
    rejection_reason: null,
    applicant_user_id: null,
    reviewed_by: null,
    reviewed_at: null,
    claimed_clinic_id: null,
    claimed_by_profile_id: null,
    claimed_at: null,
    submitted_at: '2026-12-08T10:00:00Z',
    updated_at: '2026-12-08T10:00:00Z',
    ...overrides,
  }
}

const ALL_APPS = [
  appRow(APP_OWNED_BY_A, {
    applicant_user_id: USER_A,
    admin_mobile_number: '+919111111111',
  }),
  appRow(APP_CLAIMED_BY_A, {
    claimed_by_profile_id: USER_A,
    claimed_clinic_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    status: 'approved',
  }),
  appRow(APP_PHONE_MATCH_A, {
    admin_mobile_number: '+919999999999',
  }),
  appRow(APP_PHONE_MATCH_B, {
    applicant_user_id: USER_C,
    admin_mobile_number: '+918888888888',
  }),
  appRow(APP_OTHER, {
    applicant_user_id: USER_C,
    admin_mobile_number: '+919777777777',
  }),
]

/**
 * Fake client that (worst case) returns every application row from the
 * clinic_applications query — simulating an RLS regression — so the tests
 * prove the service-layer filter is what enforces per-user visibility.
 */
function createFakeClient(options: {
  userId: string
  phone: string | null
  phoneConfirmedAt: string | null
}) {
  return {
    auth: {
      async getUser() {
        return {
          data: {
            user: {
              id: options.userId,
              phone: options.phone,
              phone_confirmed_at: options.phoneConfirmedAt,
            },
          },
          error: null,
        }
      },
    },
    from(table: string) {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        then: (
          onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) =>
          Promise.resolve({
            data: table === 'clinic_applications' ? ALL_APPS : [],
            error: null,
          }).then(onFulfilled, onRejected),
      }
      return chain
    },
  } as unknown as SupabaseClient
}

async function visibleIds(client: SupabaseClient, actor: { userId: string; role: 'user' | 'clinic_owner' | 'doctor' | 'super_admin' }) {
  const result = await listMyClinicApplications(client, actor)
  assert.equal(result.ok, true)
  if (!result.ok) return []
  return result.data.map((row) => String((row as { id: string }).id)).sort()
}

test('clinic applicant sees only own applications (applicant, claimed, verified-phone match)', async () => {
  const client = createFakeClient({
    userId: USER_A,
    phone: '9999999999', // 10-digit form of +919999999999
    phoneConfirmedAt: '2026-12-01T00:00:00Z',
  })
  const ids = await visibleIds(client, { userId: USER_A, role: 'user' })
  assert.deepEqual(ids, [APP_OWNED_BY_A, APP_CLAIMED_BY_A, APP_PHONE_MATCH_A].sort())
})

test('ordinary patient with a different verified mobile sees none of them', async () => {
  const client = createFakeClient({
    userId: USER_C,
    phone: '+919000000000',
    phoneConfirmedAt: '2026-12-01T00:00:00Z',
  })
  // USER_C owns APP_PHONE_MATCH_B / APP_OTHER as applicant_user_id in fixtures
  // only if they match; here switch identity to an unrelated patient:
  const stranger = createFakeClient({
    userId: '66666666-6666-4666-8666-666666666666',
    phone: '+919000000000',
    phoneConfirmedAt: '2026-12-01T00:00:00Z',
  })
  assert.deepEqual(await visibleIds(stranger, { userId: '66666666-6666-4666-8666-666666666666', role: 'user' }), [])
  void client
})

test('unconfirmed phone does not grant phone-match visibility', async () => {
  const client = createFakeClient({
    userId: USER_A,
    phone: '9999999999',
    phoneConfirmedAt: null,
  })
  const ids = await visibleIds(client, { userId: USER_A, role: 'user' })
  assert.deepEqual(ids, [APP_OWNED_BY_A, APP_CLAIMED_BY_A].sort())
})

test('second applicant sees only their own phone-matched application', async () => {
  const client = createFakeClient({
    userId: USER_B,
    phone: '+918888888888',
    phoneConfirmedAt: '2026-12-01T00:00:00Z',
  })
  const ids = await visibleIds(client, { userId: USER_B, role: 'user' })
  assert.deepEqual(ids, [APP_PHONE_MATCH_B])
})

test('super_admin sees all applications; doctor is denied', async () => {
  const adminClient = createFakeClient({
    userId: ADMIN_ID,
    phone: null,
    phoneConfirmedAt: null,
  })
  const ids = await visibleIds(adminClient, { userId: ADMIN_ID, role: 'super_admin' })
  assert.equal(ids.length, 5)

  const doctorClient = createFakeClient({
    userId: USER_A,
    phone: '9999999999',
    phoneConfirmedAt: '2026-12-01T00:00:00Z',
  })
  const denied = await listMyClinicApplications(doctorClient, {
    userId: USER_A,
    role: 'doctor',
  })
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.equal(denied.status, 403)
})

test('guest status service passes through uniform RPC denial as 403 without data', async () => {
  const fake = {
    async rpc() {
      return {
        data: null,
        error: {
          code: '42501',
          message: 'Not authorized to view this clinic application.',
        },
      }
    },
  } as unknown as SupabaseClient

  // Missing/invalid token and unknown id are indistinguishable by design.
  const result = await getGuestClinicApplicationStatus(fake, APP_OTHER, 'wrong-token')
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.status, 403)
    // mapDatabaseError renders 42501 uniformly — no application data or
    // existence detail leaks through the message either.
    assert.match(result.message, /permission/)
  }
})

test('login-first submission: doctor actors are blocked before any RPC call', async () => {
  let rpcCalled = false
  const fake = {
    async rpc() {
      rpcCalled = true
      return { data: [], error: null }
    },
  } as unknown as SupabaseClient

  const result = await submitAuthenticatedClinicApplication(
    fake,
    { userId: USER_A, role: 'doctor' },
    {
      clinic_name: 'Doctor Clinic',
      phone_number: '+919876543210',
      admin_full_name: 'Dr. Nope',
      admin_mobile_number: '+919876543210',
    }
  )
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.status, 403)
  assert.equal(rpcCalled, false)
})

test('migration 021 login-first: auth required, session-derived admin mobile, anon revoked', () => {
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '021_login_first_clinic_registration.sql'
    ),
    'utf8'
  )

  // Authentication is mandatory inside the RPC itself.
  assert.match(sql, /Authentication required to submit a clinic application/)
  assert.match(sql, /Doctor accounts cannot submit clinic owner applications/)
  assert.match(sql, /Verify your mobile number before submitting a clinic application/)

  // Admin mobile is derived from the verified auth phone, never trusted
  // from the client-supplied parameter.
  assert.match(sql, /system of record for the admin mobile is the caller's verified/)
  assert.match(sql, /FROM auth\.users u\s+WHERE u\.id = v_uid/)

  // Applicant always bound to the session user; no clinic/role side effects
  // at submission (status starts pending, no profiles UPDATE here).
  assert.match(sql, /applicant_user_id\s*\n?\s*\) VALUES \(/)
  assert.equal(/UPDATE public\.profiles/.test(sql), false)
  assert.equal(/INSERT INTO public\.clinics/.test(sql), false)

  // Guest (anon) execution revoked on all three tracking RPCs.
  assert.match(sql, /submit_clinic_application[\s\S]*?FROM PUBLIC, anon/)
  assert.match(sql, /get_clinic_application_status\(uuid, text\) FROM PUBLIC, anon/)
  assert.match(sql, /resubmit_guest_clinic_application[\s\S]*?FROM PUBLIC, anon/)

  // Resubmit also authorizes verified-admin-mobile matches (legacy rows).
  assert.match(sql, /private\.phone_digits_match\(v_auth_phone, v_existing\.admin_mobile_number\)/)
})

test('migration 020 hardens status access: uniform denial, post-claim token revocation, no hash return', () => {
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '020_clinic_status_access_hardening.sql'
    ),
    'utf8'
  )

  // No existence oracle: the P0002 "not found" branch is gone.
  assert.equal(sql.includes("ERRCODE = 'P0002'"), false)
  assert.match(sql, /Not authorized to view this clinic application/)

  // Token honored only while unclaimed (status + resubmit).
  const tokenGuardCount = (sql.match(/claimed_clinic_id IS NULL/g) ?? []).length
  assert.ok(tokenGuardCount >= 2, 'token must be revoked after claim in both RPCs')

  // Hash is compared server-side but never returned by resubmit.
  assert.match(sql, /private\.hash_status_token/)
  assert.equal(/RETURNS public\.clinic_applications/.test(sql), false)
  assert.match(sql, /RETURNS TABLE/)
  assert.equal(/RETURN v_updated;/.test(sql), false)

  // Grants unchanged: anon required for guest token flow, no PUBLIC execute.
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.get_clinic_application_status\(uuid, text\) TO anon, authenticated, service_role/)
})
