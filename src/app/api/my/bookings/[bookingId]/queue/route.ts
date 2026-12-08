import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { getMyBookingLiveQueue } from '@/lib/bookings/service'

type RouteContext = { params: Promise<{ bookingId: string }> }

export async function GET(_request: NextRequest, context: RouteContext) {
  const { bookingId } = await context.params
  if (!isValidUuid(bookingId)) {
    return jsonError(400, 'Invalid bookingId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await getMyBookingLiveQueue(supabase, actor.data, bookingId)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ queue: result.data }, 200)
}
