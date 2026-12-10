import { type NextRequest } from 'next/server'
import { jsonError, jsonOk, jsonRateLimited } from '@/lib/http/responses'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import { createServiceRoleClient } from '@/lib/supabase/admin'
import {
  findActiveClinicApplicationByPhone,
  getApplicantTestOtpConfig,
  validateTestOtpSendInput,
} from '@/lib/auth/applicant-test-otp'

const IP_RATE_LIMIT = { maxRequests: 10, windowMs: 15 * 60 * 1000 }
const PHONE_RATE_LIMIT = { maxRequests: 5, windowMs: 15 * 60 * 1000 }

export async function POST(request: NextRequest) {
  const config = getApplicantTestOtpConfig()
  if (!config.enabled) {
    return jsonError(404, 'Not found.')
  }
  if (!config.code) {
    return jsonError(503, 'Applicant test OTP code is not configured.')
  }

  const clientIp = extractClientIp(request)
  const ipLimit = checkRateLimit(`applicant-test-otp:send:ip:${clientIp}`, IP_RATE_LIMIT)
  if (!ipLimit.allowed) {
    return jsonRateLimited(
      'Too many test OTP requests from this network. Please wait before trying again.',
      ipLimit.retryAfterSeconds
    )
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateTestOtpSendInput(body)
  if (!parsed.ok) {
    return jsonError(parsed.status, parsed.message, parsed.errors)
  }

  const phoneLimit = checkRateLimit(
    `applicant-test-otp:send:phone:${parsed.digits}`,
    PHONE_RATE_LIMIT
  )
  if (!phoneLimit.allowed) {
    return jsonRateLimited(
      'Too many test OTP requests for this mobile number. Please wait before trying again.',
      phoneLimit.retryAfterSeconds
    )
  }

  let adminClient
  try {
    adminClient = createServiceRoleClient()
  } catch {
    return jsonError(503, 'Applicant test OTP service is not configured on this server.')
  }

  const appLookup = await findActiveClinicApplicationByPhone(
    adminClient,
    parsed.candidateDigits
  )
  if (!appLookup.ok) {
    return jsonError(appLookup.status, appLookup.message, appLookup.errors)
  }

  return jsonOk({ sent: true, mode: 'test_otp' as const }, 200)
}
