import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js'
import { normalizeMobileNumber, validateOtpCode } from './phone.ts'
import type { ServiceResult } from '../clinics/service.ts'

export interface ApplicantTestOtpConfig {
  enabled: boolean
  code: string | null
}

export interface ApplicantApplicationMatch {
  id: string
  status: 'pending' | 'approved' | 'rejected'
  admin_full_name: string
  admin_mobile_digits: string
}

export interface ApplicantTestOtpSessionResult {
  access_token: string
  refresh_token: string
}

export interface ApplicantTestOtpDependencies {
  adminClient: SupabaseClient
  signInWithPassword: (
    phone: string,
    password: string
  ) => Promise<{
    accessToken: string | null
    refreshToken: string | null
    errorMessage: string | null
  }>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getApplicantTestOtpConfig(
  env: Record<string, string | undefined> = process.env
): ApplicantTestOtpConfig {
  const enabled = env.ENABLE_APPLICANT_TEST_OTP === 'true'
  if (!enabled) {
    return { enabled: false, code: null }
  }

  const rawCode = env.APPLICANT_TEST_OTP_CODE?.trim() ?? ''
  if (!/^\d{6}$/.test(rawCode)) {
    return { enabled: true, code: null }
  }

  return { enabled: true, code: rawCode }
}

export function normalizeApplicantPhone(
  rawPhone: unknown
): { ok: true; e164: string; digits: string; candidateDigits: string[] } | { ok: false; message: string } {
  if (typeof rawPhone !== 'string') {
    return { ok: false, message: 'phone must be a string.' }
  }

  const normalized = normalizeMobileNumber(rawPhone, '+91')
  if (!normalized.ok) {
    return { ok: false, message: normalized.error }
  }

  const e164 = normalized.e164
  const digits = e164.slice(1)
  const candidateDigits = [digits]
  if (digits.startsWith('91') && digits.length === 12) {
    candidateDigits.push(digits.slice(2))
  }

  return { ok: true, e164, digits, candidateDigits }
}

export function validateTestOtpSendInput(
  raw: unknown
): { ok: true; e164: string; digits: string; candidateDigits: string[] } | { ok: false; status: number; message: string; errors: Record<string, string> } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      status: 400,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const phone = normalizeApplicantPhone(raw.phone)
  if (!phone.ok) {
    return {
      ok: false,
      status: 400,
      message: phone.message,
      errors: { phone: phone.message },
    }
  }

  return phone
}

export function validateTestOtpVerifyInput(
  raw: unknown
):
  | { ok: true; e164: string; digits: string; candidateDigits: string[]; token: string }
  | { ok: false; status: number; message: string; errors: Record<string, string> } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      status: 400,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}
  const phone = normalizeApplicantPhone(raw.phone)
  if (!phone.ok) {
    errors.phone = phone.message
  }

  const rawToken = typeof raw.token === 'string' ? raw.token : ''
  const otp = validateOtpCode(rawToken)
  if (!otp.ok) {
    errors.token = otp.error
  }

  if (!phone.ok || !otp.ok || Object.keys(errors).length > 0) {
    return {
      ok: false,
      status: 400,
      message: !phone.ok ? phone.message : otp.ok ? 'Invalid input.' : otp.error,
      errors,
    }
  }

  return {
    ok: true,
    e164: phone.e164,
    digits: phone.digits,
    candidateDigits: phone.candidateDigits,
    token: otp.token,
  }
}

export function verifyConstantTimeOtp(provided: string, expected: string): boolean {
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) {
    return false
  }
  return timingSafeEqual(left, right)
}

function phoneDigitsMatchStrict(leftPhone: string | undefined, targetDigits: string): boolean {
  if (!leftPhone) return false
  const leftDigits = leftPhone.replace(/\D/g, '')
  if (!leftDigits) return false
  if (leftDigits === targetDigits) return true
  if (leftDigits.length === 10 && `91${leftDigits}` === targetDigits) return true
  if (targetDigits.length === 10 && `91${targetDigits}` === leftDigits) return true
  return false
}

export async function findActiveClinicApplicationByPhone(
  adminClient: SupabaseClient,
  candidateDigits: string[]
): Promise<ServiceResult<ApplicantApplicationMatch>> {
  const { data, error } = await adminClient
    .from('clinic_applications')
    .select('id, status, admin_full_name, admin_mobile_digits')
    .is('archived_at', null)
    .in('status', ['pending', 'approved', 'rejected'])
    .in('admin_mobile_digits', candidateDigits)
    .order('submitted_at', { ascending: false })
    .limit(1)

  if (error) {
    return {
      ok: false,
      status: 500,
      message: 'Failed to look up clinic application.',
    }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return {
      ok: false,
      status: 404,
      message: 'No active clinic application found for this mobile number.',
    }
  }

  return { ok: true, status: 200, data: row as ApplicantApplicationMatch }
}

async function findAuthUserByDigits(
  adminClient: SupabaseClient,
  digits: string
): Promise<{ user: User | null; error: string | null }> {
  let page = 1
  const perPage = 1000

  while (true) {
    const { data, error } = await adminClient.auth.admin.listUsers({
      page,
      perPage,
    })

    if (error) {
      return { user: null, error: error.message }
    }

    const users = data?.users ?? []
    const matched = users.find((u) => phoneDigitsMatchStrict(u.phone, digits))
    if (matched) {
      return { user: matched, error: null }
    }

    if (users.length < perPage) {
      return { user: null, error: null }
    }

    page += 1
  }
}

export function createPublicSignInWithPassword(): ApplicantTestOtpDependencies['signInWithPassword'] {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim()

  return async (phone: string, password: string) => {
    if (!url || !publishableKey) {
      return {
        accessToken: null,
        refreshToken: null,
        errorMessage: 'Supabase public configuration is missing.',
      }
    }

    const client = createClient(url, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    })

    const { data, error } = await client.auth.signInWithPassword({
      phone,
      password,
    })

    if (error || !data.session) {
      return {
        accessToken: null,
        refreshToken: null,
        errorMessage: error?.message ?? 'Failed to establish Supabase session.',
      }
    }

    return {
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      errorMessage: null,
    }
  }
}

export async function issueApplicantTestOtpSession(
  deps: ApplicantTestOtpDependencies,
  input: { e164: string; digits: string; candidateDigits: string[]; token: string },
  expectedCode: string
): Promise<ServiceResult<ApplicantTestOtpSessionResult>> {
  if (!verifyConstantTimeOtp(input.token, expectedCode)) {
    return {
      ok: false,
      status: 401,
      message: 'Invalid verification code.',
    }
  }

  const appResult = await findActiveClinicApplicationByPhone(
    deps.adminClient,
    input.candidateDigits
  )
  if (!appResult.ok) {
    return appResult
  }

  const application = appResult.data
  const existingLookup = await findAuthUserByDigits(deps.adminClient, input.digits)
  if (existingLookup.error) {
    return {
      ok: false,
      status: 500,
      message: 'Failed to inspect applicant auth account.',
    }
  }

  let targetUser = existingLookup.user
  if (targetUser) {
    const { data: profile } = await deps.adminClient
      .from('profiles')
      .select('role')
      .eq('id', targetUser.id)
      .maybeSingle()

    if (profile?.role === 'super_admin' || profile?.role === 'doctor') {
      return {
        ok: false,
        status: 403,
        message: 'Test OTP login cannot be used for super_admin or doctor accounts.',
      }
    }
  }

  // Ephemeral 32-byte random password used solely to exchange for a real GoTrue session.
  // Never stored, logged, or returned to any caller.
  const ephemeralPassword = randomBytes(32).toString('hex')

  if (targetUser) {
    const { data: updated, error: updateError } =
      await deps.adminClient.auth.admin.updateUserById(targetUser.id, {
        phone: input.e164,
        phone_confirm: true,
        password: ephemeralPassword,
      })

    if (updateError || !updated.user) {
      return {
        ok: false,
        status: 500,
        message: 'Failed to prepare applicant session account.',
      }
    }
    targetUser = updated.user
  } else {
    const { data: created, error: createError } =
      await deps.adminClient.auth.admin.createUser({
        phone: input.e164,
        phone_confirm: true,
        password: ephemeralPassword,
        user_metadata: {
          full_name: application.admin_full_name,
        },
      })

    if (createError) {
      // Handle concurrent user creation race cleanly
      const retryLookup = await findAuthUserByDigits(deps.adminClient, input.digits)
      if (!retryLookup.user) {
        return {
          ok: false,
          status: 500,
          message: 'Failed to create applicant auth account.',
        }
      }
      const { data: updated, error: updateError } =
        await deps.adminClient.auth.admin.updateUserById(retryLookup.user.id, {
          phone: input.e164,
          phone_confirm: true,
          password: ephemeralPassword,
        })
      if (updateError || !updated.user) {
        return {
          ok: false,
          status: 500,
          message: 'Failed to update applicant auth account.',
        }
      }
      targetUser = updated.user
    } else if (!created.user) {
      return {
        ok: false,
        status: 500,
        message: 'Auth account creation did not return a user.',
      }
    } else {
      targetUser = created.user
    }
  }

  const session = await deps.signInWithPassword(input.e164, ephemeralPassword)
  if (session.errorMessage || !session.accessToken || !session.refreshToken) {
    return {
      ok: false,
      status: 500,
      message: session.errorMessage || 'Failed to generate applicant session.',
    }
  }

  return {
    ok: true,
    status: 200,
    data: {
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
    },
  }
}
