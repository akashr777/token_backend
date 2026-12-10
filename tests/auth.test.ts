import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { normalizeMobileNumber, validateOtpCode } from '../src/lib/auth/phone.ts'
import { mapSupabaseAuthError } from '../src/lib/auth/errors.ts'
import { APP_ROLES, isValidAppRole } from '../src/lib/auth/roles.ts'

test('normalizeMobileNumber converts 10-digit local numbers to E.164', () => {
  const res = normalizeMobileNumber('9876543210', '+91')
  assert.deepEqual(res, { ok: true, e164: '+919876543210' })
})

test('normalizeMobileNumber strips formatting and handles 00 prefix', () => {
  assert.deepEqual(normalizeMobileNumber('+91 98765-43210'), {
    ok: true,
    e164: '+919876543210',
  })
  assert.deepEqual(normalizeMobileNumber('00971501234567'), {
    ok: true,
    e164: '+971501234567',
  })
})

test('normalizeMobileNumber rejects invalid mobile numbers', () => {
  assert.equal(normalizeMobileNumber('').ok, false)
  assert.equal(normalizeMobileNumber('12345').ok, false)
  assert.equal(normalizeMobileNumber('+0123456789').ok, false)
  assert.equal(normalizeMobileNumber('abc9876543').ok, false)
})

test('validateOtpCode requires exact 6 digits', () => {
  assert.deepEqual(validateOtpCode(' 123456 '), { ok: true, token: '123456' })
  assert.equal(validateOtpCode('').ok, false)
  assert.equal(validateOtpCode('12345').ok, false)
  assert.equal(validateOtpCode('12345a').ok, false)
})

test('mapSupabaseAuthError handles invalid, expired, rate-limited, and disabled OTP errors', () => {
  assert.equal(
    mapSupabaseAuthError({ code: 'otp_expired', message: 'Token has expired or is invalid' }, 'verify_otp').kind,
    'invalid_or_expired_otp'
  )
  assert.equal(
    mapSupabaseAuthError({ message: 'OTP expired' }, 'verify_otp').kind,
    'expired_otp'
  )
  assert.equal(
    mapSupabaseAuthError({ code: 'invalid_otp', message: 'Invalid token' }, 'verify_otp').kind,
    'invalid_otp'
  )
  assert.equal(
    mapSupabaseAuthError({ code: 'over_sms_send_rate_limit', status: 429 }, 'send_otp').kind,
    'rate_limited'
  )
  assert.equal(
    mapSupabaseAuthError({ message: 'Signups not allowed for otp' }, 'send_otp').kind,
    'user_not_found'
  )
  assert.equal(
    mapSupabaseAuthError({ message: 'Unsupported phone provider' }, 'send_otp').kind,
    'provider_disabled'
  )
})

test('supported application roles include user, clinic_owner, doctor, super_admin and reject receptionist', () => {
  for (const role of ['user', 'clinic_owner', 'doctor', 'super_admin']) {
    assert.equal(isValidAppRole(role), true)
    assert.ok(APP_ROLES.includes(role as (typeof APP_ROLES)[number]))
  }
  assert.equal(isValidAppRole('receptionist'), false)
  assert.equal(isValidAppRole('admin'), false)
  assert.equal(isValidAppRole(null), false)
})

test('frontend and non-admin app src contain no service-role keys or secret keys', () => {
  const roots = [
    path.resolve(process.cwd(), 'src'),
    path.resolve(process.cwd(), 'tokendesk-frontend', 'src'),
  ]
  const allowedAdminFactory = path.resolve(process.cwd(), 'src', 'lib', 'supabase', 'admin.ts')
  const files: string[] = []

  function walk(dir: string) {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push(full)
    }
  }
  for (const root of roots) walk(root)

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    // Embedded secret key literals must never appear anywhere
    assert.equal(
      /sb_secret_[A-Za-z0-9_-]{8,}/.test(content),
      false,
      `Hardcoded secret literal found in ${file}`
    )
    if (path.resolve(file) === allowedAdminFactory) {
      assert.match(content, /typeof window !== 'undefined'/)
      continue
    }
    assert.equal(
      /service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/i.test(content),
      false,
      `Forbidden secret reference found in ${file}`
    )
  }
})
