import { type NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import { jsonError } from '@/lib/http/responses'
import {
  createPublicGuestBooking,
  normalizePublicBookingPhoneDigits,
  validatePublicGuestBookingInput,
} from '@/lib/bookings/public-guest'

const IP_RATE_LIMIT = { maxRequests: 15, windowMs: 15 * 60 * 1000 }
const PHONE_SESSION_RATE_LIMIT = { maxRequests: 6, windowMs: 15 * 60 * 1000 }
const PHONE_GLOBAL_RATE_LIMIT = { maxRequests: 20, windowMs: 15 * 60 * 1000 }

function rateLimitExceededResponse(message: string, retryAfterSeconds: number) {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSeconds),
        'Cache-Control': 'private, no-store',
      },
    }
  )
}

export async function POST(request: NextRequest) {
  const clientIp = extractClientIp(request)
  const ipLimit = checkRateLimit(`public-booking:ip:${clientIp}`, IP_RATE_LIMIT)
  if (!ipLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many booking requests from this network. Please wait before trying again.',
      ipLimit.retryAfterSeconds
    )
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validatePublicGuestBookingInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const mobileDigits = normalizePublicBookingPhoneDigits(parsed.data.patient_phone)
  const phoneSessionLimit = checkRateLimit(
    `public-booking:phone-session:${mobileDigits}:${parsed.data.session_date_id}`,
    PHONE_SESSION_RATE_LIMIT
  )
  if (!phoneSessionLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many booking attempts for this mobile number in this session. Please wait before trying again.',
      phoneSessionLimit.retryAfterSeconds
    )
  }

  const phoneGlobalLimit = checkRateLimit(
    `public-booking:phone:${mobileDigits}`,
    PHONE_GLOBAL_RATE_LIMIT
  )
  if (!phoneGlobalLimit.allowed) {
    return rateLimitExceededResponse(
      'Too many booking attempts for this mobile number. Please wait before trying again.',
      phoneGlobalLimit.retryAfterSeconds
    )
  }

  const supabase = await createClient()
  const result = await createPublicGuestBooking(supabase, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return NextResponse.json(result.data, {
    status: 201,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}
