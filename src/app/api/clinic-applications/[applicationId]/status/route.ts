import { type NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import { isValidUuid } from '@/lib/clinics/validation'
import { getGuestClinicApplicationStatus } from '@/lib/clinics/applications'

type RouteContext = { params: Promise<{ applicationId: string }> }

const STATUS_RATE_LIMIT = { maxRequests: 30, windowMs: 15 * 60 * 1000 }

export async function GET(request: NextRequest, context: RouteContext) {
  const { applicationId } = await context.params
  if (!isValidUuid(applicationId)) {
    return jsonError(400, 'Invalid applicationId UUID.')
  }

  // Throttle ID/token probing. The tracking token is only ever accepted via
  // the x-application-token header — never the query string — so it cannot
  // land in access logs.
  const ipLimit = checkRateLimit(
    `clinic-status:ip:${extractClientIp(request)}`,
    STATUS_RATE_LIMIT
  )
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many status checks. Please wait before trying again.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(ipLimit.retryAfterSeconds),
          'Cache-Control': 'private, no-store',
        },
      }
    )
  }

  const token = request.headers.get('x-application-token') ?? null

  const supabase = await createClient()
  const result = await getGuestClinicApplicationStatus(supabase, applicationId, token)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ application: result.data }, 200)
}
