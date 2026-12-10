import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { SupabaseClient, User } from '@supabase/supabase-js'

import {
  findActiveClinicApplicationByPhone,
  getApplicantTestOtpConfig,
  issueApplicantTestOtpSession,
  validateTestOtpSendInput,
  validateTestOtpVerifyInput,
} from '../src/lib/auth/applicant-test-otp.ts'

test('getApplicantTestOtpConfig is disabled unless ENABLE_APPLICANT_TEST_OTP=true and code is explicit 6 digits', () => {
  assert.deepEqual(getApplicantTestOtpConfig({}), { enabled: false, code: null })
  assert.deepEqual(
    getApplicantTestOtpConfig({ ENABLE_APPLICANT_TEST_OTP: 'false', APPLICANT_TEST_OTP_CODE: '123456' }),
    { enabled: false, code: null }
  )
  assert.deepEqual(
    getApplicantTestOtpConfig({ ENABLE_APPLICANT_TEST_OTP: '1', APPLICANT_TEST_OTP_CODE: '123456' }),
    { enabled: false, code: null }
  )
  // Must never default to a hardcoded OTP when APPLICANT_TEST_OTP_CODE is unset or invalid
  assert.deepEqual(
    getApplicantTestOtpConfig({ ENABLE_APPLICANT_TEST_OTP: 'true' }),
    { enabled: true, code: null }
  )
  assert.deepEqual(
    getApplicantTestOtpConfig({ ENABLE_APPLICANT_TEST_OTP: 'true', APPLICANT_TEST_OTP_CODE: '1234' }),
    { enabled: true, code: null }
  )
  assert.deepEqual(
    getApplicantTestOtpConfig({ ENABLE_APPLICANT_TEST_OTP: 'true', APPLICANT_TEST_OTP_CODE: '654321' }),
    { enabled: true, code: '654321' }
  )
})

test('validateTestOtpSendInput and validateTestOtpVerifyInput normalize phones and validate 6-digit codes', () => {
  const sendBad = validateTestOtpSendInput({ phone: '123' })
  assert.equal(sendBad.ok, false)
  if (!sendBad.ok) assert.equal(sendBad.status, 400)

  const sendOk = validateTestOtpSendInput({ phone: '9876543210' })
  assert.equal(sendOk.ok, true)
  if (sendOk.ok) {
    assert.equal(sendOk.e164, '+919876543210')
    assert.equal(sendOk.digits, '919876543210')
    assert.deepEqual(sendOk.candidateDigits, ['919876543210', '9876543210'])
  }

  const verifyBad = validateTestOtpVerifyInput({ phone: '+919876543210', token: 'abc' })
  assert.equal(verifyBad.ok, false)
  if (!verifyBad.ok) assert.equal(verifyBad.status, 400)

  const verifyOk = validateTestOtpVerifyInput({ phone: '+91 98765 43210', token: '123456' })
  assert.equal(verifyOk.ok, true)
  if (verifyOk.ok) {
    assert.equal(verifyOk.e164, '+919876543210')
    assert.equal(verifyOk.token, '123456')
  }
})

function buildMockAdminClient(options: {
  applications: Array<{
    id: string
    status: 'pending' | 'approved' | 'rejected'
    admin_full_name: string
    admin_mobile_digits: string
    archived_at: string | null
  }>
  users: User[]
  profiles: Record<string, string>
}) {
  const users = [...options.users]
  const profiles = { ...options.profiles }

  const adminClient = {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const inFilters: Record<string, unknown[]> = {}
      const isNullCols: string[] = []

      const query = {
        select() {
          return query
        },
        eq(col: string, val: unknown) {
          filters[col] = val
          return query
        },
        in(col: string, vals: unknown[]) {
          inFilters[col] = vals
          return query
        },
        is(col: string, val: unknown) {
          if (val === null) isNullCols.push(col)
          return query
        },
        order() {
          return query
        },
        limit() {
          if (table !== 'clinic_applications') {
            return Promise.resolve({ data: [], error: null })
          }
          const matched = options.applications.filter((app) => {
            if (isNullCols.includes('archived_at') && app.archived_at !== null) return false
            if (inFilters.status && !inFilters.status.includes(app.status)) return false
            if (
              inFilters.admin_mobile_digits &&
              !inFilters.admin_mobile_digits.includes(app.admin_mobile_digits)
            ) {
              return false
            }
            return true
          })
          return Promise.resolve({ data: matched.slice(0, 1), error: null })
        },
        maybeSingle() {
          if (table === 'profiles') {
            const role = profiles[String(filters.id)]
            return Promise.resolve({
              data: role ? { role } : null,
              error: null,
            })
          }
          return Promise.resolve({ data: null, error: null })
        },
      }
      return query
    },
    auth: {
      admin: {
        async listUsers() {
          return { data: { users }, error: null }
        },
        async createUser(attrs: { phone: string; phone_confirm: boolean; password: string }) {
          const created = {
            id: `user-${users.length + 1}`,
            phone: attrs.phone.replace(/^\+/, ''),
            phone_confirmed_at: attrs.phone_confirm ? '2026-12-10T06:00:00Z' : null,
          } as unknown as User
          users.push(created)
          profiles[created.id] = 'user'
          return { data: { user: created }, error: null }
        },
        async updateUserById(id: string, attrs: { phone?: string; phone_confirm?: boolean; password?: string }) {
          const found = users.find((u) => u.id === id)
          if (!found) {
            return { data: { user: null }, error: { message: 'User not found' } }
          }
          if (attrs.phone) found.phone = attrs.phone.replace(/^\+/, '')
          if (attrs.phone_confirm) found.phone_confirmed_at = '2026-12-10T06:00:00Z'
          return { data: { user: found }, error: null }
        },
      },
    },
  } as unknown as SupabaseClient

  return { adminClient, users }
}

test('findActiveClinicApplicationByPhone finds active applications and rejects missing or archived numbers with 404', async () => {
  const { adminClient } = buildMockAdminClient({
    applications: [
      {
        id: 'app-1',
        status: 'pending',
        admin_full_name: 'Dr. Kavya',
        admin_mobile_digits: '919876543210',
        archived_at: null,
      },
      {
        id: 'app-archived',
        status: 'pending',
        admin_full_name: 'Archived Clinic',
        admin_mobile_digits: '919999999999',
        archived_at: '2026-12-09T10:00:00Z',
      },
    ],
    users: [],
    profiles: {},
  })

  const found = await findActiveClinicApplicationByPhone(adminClient, ['919876543210'])
  assert.equal(found.ok, true)

  const archived = await findActiveClinicApplicationByPhone(adminClient, ['919999999999'])
  assert.equal(archived.ok, false)
  if (!archived.ok) assert.equal(archived.status, 404)

  const missing = await findActiveClinicApplicationByPhone(adminClient, ['918888888888'])
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.status, 404)
})

test('issueApplicantTestOtpSession verifies OTP, creates/confirms applicant auth user, blocks privileged roles, and mints real session', async () => {
  const { adminClient, users } = buildMockAdminClient({
    applications: [
      {
        id: 'app-pending',
        status: 'pending',
        admin_full_name: 'Dr. Pending',
        admin_mobile_digits: '919876543210',
        archived_at: null,
      },
      {
        id: 'app-super-admin',
        status: 'pending',
        admin_full_name: 'Super Admin',
        admin_mobile_digits: '917034579250',
        archived_at: null,
      },
    ],
    users: [
      {
        id: 'sa-1',
        phone: '917034579250',
        phone_confirmed_at: '2026-12-01T00:00:00Z',
      } as unknown as User,
    ],
    profiles: {
      'sa-1': 'super_admin',
    },
  })

  let capturedPassword: string | null = null
  const deps = {
    adminClient,
    async signInWithPassword(phone: string, password: string) {
      capturedPassword = password
      return {
        accessToken: `jwt-for-${phone}`,
        refreshToken: `refresh-for-${phone}`,
        errorMessage: null,
      }
    },
  }

  // Wrong OTP -> 401
  const wrongOtp = await issueApplicantTestOtpSession(
    deps,
    {
      e164: '+919876543210',
      digits: '919876543210',
      candidateDigits: ['919876543210', '9876543210'],
      token: '000000',
    },
    '654321'
  )
  assert.equal(wrongOtp.ok, false)
  if (!wrongOtp.ok) assert.equal(wrongOtp.status, 401)

  // Unregistered phone -> 404
  const unknownPhone = await issueApplicantTestOtpSession(
    deps,
    {
      e164: '+919111111111',
      digits: '919111111111',
      candidateDigits: ['919111111111', '9111111111'],
      token: '654321',
    },
    '654321'
  )
  assert.equal(unknownPhone.ok, false)
  if (!unknownPhone.ok) assert.equal(unknownPhone.status, 404)

  // Super Admin account cannot use staging test-OTP route -> 403
  const blockedSuperAdmin = await issueApplicantTestOtpSession(
    deps,
    {
      e164: '+917034579250',
      digits: '917034579250',
      candidateDigits: ['917034579250', '7034579250'],
      token: '654321',
    },
    '654321'
  )
  assert.equal(blockedSuperAdmin.ok, false)
  if (!blockedSuperAdmin.ok) assert.equal(blockedSuperAdmin.status, 403)

  // Valid guest applicant -> creates auth user with phone_confirm:true and returns session tokens
  const firstLogin = await issueApplicantTestOtpSession(
    deps,
    {
      e164: '+919876543210',
      digits: '919876543210',
      candidateDigits: ['919876543210', '9876543210'],
      token: '654321',
    },
    '654321'
  )
  assert.equal(firstLogin.ok, true)
  if (firstLogin.ok) {
    assert.equal(firstLogin.data.access_token, 'jwt-for-+919876543210')
    assert.equal(firstLogin.data.refresh_token, 'refresh-for-+919876543210')
  }
  assert.equal(users.length, 2)
  const pwd = capturedPassword as string | null
  assert.ok(pwd !== null && pwd.length >= 32)

  // Repeat login reuses existing auth user cleanly
  const secondLogin = await issueApplicantTestOtpSession(
    deps,
    {
      e164: '+919876543210',
      digits: '919876543210',
      candidateDigits: ['919876543210', '9876543210'],
      token: '654321',
    },
    '654321'
  )
  assert.equal(secondLogin.ok, true)
  assert.equal(users.length, 2)
})

test('applicant-test-otp routes fail closed when disabled, enforce rate limits, and contain no hardcoded OTP', () => {
  const sendRoute = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'auth', 'applicant-test-otp', 'send', 'route.ts'),
    'utf8'
  )
  const verifyRoute = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'auth', 'applicant-test-otp', 'verify', 'route.ts'),
    'utf8'
  )
  const helper = fs.readFileSync(
    path.join(process.cwd(), 'src', 'lib', 'auth', 'applicant-test-otp.ts'),
    'utf8'
  )

  for (const route of [sendRoute, verifyRoute]) {
    assert.match(route, /if \(!config\.enabled\)\s*\{\s*return jsonError\(404/)
    assert.match(route, /checkRateLimit/)
  }

  assert.equal(helper.includes('123456'), false)
  assert.match(helper, /ENABLE_APPLICANT_TEST_OTP === 'true'/)
  assert.match(helper, /timingSafeEqual/)
})
