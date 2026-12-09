import { type NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { checkRateLimit, extractClientIp } from '@/lib/http/rate-limit'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { getPublicGuestBookingQueue } from '@/lib/bookings/public-guest'

type RouteContext = { params: Promise<{ bookingId: string }> }

const QUEUE_LOOKUP_RATE_LIMIT = { maxRequests: 40, windowMs: 15 * 60 * 1000 }

export async function GET(request: NextRequest, context: RouteContext) {
  const clientIp = extractClientIp(request)
  const ipLimit = checkRateLimit(`public-booking-queue:ip:${clientIp}`, QUEUE_LOOKUP_RATE_LIMIT)
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: 'Too many queue status checks. Please wait before trying again.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(ipLimit.retryAfterSeconds),
          'Cache-Control': 'private, no-store',
        },
      }
    )
  }

  const { bookingId } = await context.params
  const phone = request.nextUrl.searchParams.get('phone')
  const statusToken =
    request.nextUrl.searchParams.get('token') ??
    request.headers.get('x-booking-status-token')

  const supabase = await createClient()
  const result = await getPublicGuestBookingQueue(supabase, bookingId, {
    phone,
    statusToken,
  })
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ queue: result.data }, 200)
}
