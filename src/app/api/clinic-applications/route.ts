import { type NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import {
  normalizeApplicationPhoneDigits,
  submitGuestClinicApplication,
  validatePublicClinicApplicationInput,
} from '@/lib/clinics/applications'

const IP_RATE_LIMIT = { maxRequests: 5, windowMs: 15 * 60 * 1000 }
const PHONE_RATE_LIMIT = { maxRequests: 3, windowMs: 15 * 60 * 1000 }

export async function POST(request: NextRequest) {
  const clientIp = extractClientIp(request)
  const ipLimit = checkRateLimit(`clinic-app:ip:${clientIp}`, IP_RATE_LIMIT)
  if (!ipLimit.allowed) {
    return NextResponse.json(
      {
        error:
          'Too many clinic applications submitted from this network. Please wait before trying again.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(ipLimit.retryAfterSeconds),
          'Cache-Control': 'private, no-store',
        },
      }
    )
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validatePublicClinicApplicationInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const mobileDigits = normalizeApplicationPhoneDigits(parsed.data.admin_mobile_number)
  const phoneLimit = checkRateLimit(`clinic-app:phone:${mobileDigits}`, PHONE_RATE_LIMIT)
  if (!phoneLimit.allowed) {
    return NextResponse.json(
      {
        error:
          'Too many clinic applications submitted for this admin mobile number recently. Please wait before trying again.',
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(phoneLimit.retryAfterSeconds),
          'Cache-Control': 'private, no-store',
        },
      }
    )
  }

  const supabase = await createClient()
  const result = await submitGuestClinicApplication(supabase, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ application: result.data }, 201)
}
