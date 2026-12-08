import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { listMyBookings } from '@/lib/bookings/service'

export async function GET(request: NextRequest) {
  const activeParam = request.nextUrl.searchParams.get('active')
  let activeOnly: boolean | undefined
  if (activeParam !== null) {
    if (activeParam === 'true') activeOnly = true
    else if (activeParam === 'false') activeOnly = false
    else return jsonError(400, 'active query param must be "true" or "false".')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await listMyBookings(supabase, actor.data, { activeOnly })
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ bookings: result.data }, 200)
}
