import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { cancelClinicBooking } from '@/lib/clinics/team'

type RouteContext = {
  params: Promise<{ clinicId: string; bookingId: string }>
}

export async function POST(_request: NextRequest, context: RouteContext) {
  const { clinicId, bookingId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(bookingId)) return jsonError(400, 'Invalid bookingId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await cancelClinicBooking(supabase, actor.data, clinicId, bookingId)
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ booking: result.data }, 200)
}
