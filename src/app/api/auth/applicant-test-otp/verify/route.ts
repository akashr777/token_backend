import { type NextRequest } from 'next/server'
import { jsonError, jsonOk, jsonRateLimited } from '@/lib/http/responses'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import { createServiceRoleClient } from '@/lib/supabase/admin'
import {
  createPublicSignInWithPassword,
  getApplicantTestOtpConfig,
  issueApplicantTestOtpSession,
  validateTestOtpVerifyInput,
} from '@/lib/auth/applicant-test-otp'

const IP_RATE_LIMIT = { maxRequests: 15, windowMs: 15 * 60 * 1000 }
const PHONE_RATE_LIMIT = { maxRequests: 8, windowMs: 15 * 60 * 1000 }

export async function POST(request: NextRequest) {
  const config = getApplicantTestOtpConfig()
  if (!config.enabled) {
    return jsonError(404, 'Not found.')
  }
  if (!config.code) {
    return jsonError(503, 'Applicant test OTP code is not configured.')
  }

  const clientIp = extractClientIp(request)
  const ipLimit = checkRateLimit(
    `applicant-test-otp:verify:ip:${clientIp}`,
    IP_RATE_LIMIT
  )
  if (!ipLimit.allowed) {
    return jsonRateLimited(
      'Too many verification attempts from this network. Please wait before trying again.',
      ipLimit.retryAfterSeconds
    )
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateTestOtpVerifyInput(body)
  if (!parsed.ok) {
    return jsonError(parsed.status, parsed.message, parsed.errors)
  }

  const phoneLimit = checkRateLimit(
    `applicant-test-otp:verify:phone:${parsed.digits}`,
    PHONE_RATE_LIMIT
  )
  if (!phoneLimit.allowed) {
    return jsonRateLimited(
      'Too many verification attempts for this mobile number. Please wait before trying again.',
      phoneLimit.retryAfterSeconds
    )
  }

  let adminClient
  try {
    adminClient = createServiceRoleClient()
  } catch {
    return jsonError(503, 'Applicant test OTP service is not configured on this server.')
  }

  const sessionResult = await issueApplicantTestOtpSession(
    {
      adminClient,
      signInWithPassword: createPublicSignInWithPassword(),
    },
    parsed,
    config.code
  )

  if (!sessionResult.ok) {
    return jsonError(sessionResult.status, sessionResult.message, sessionResult.errors)
  }

  return jsonOk(sessionResult.data, 200)
}
