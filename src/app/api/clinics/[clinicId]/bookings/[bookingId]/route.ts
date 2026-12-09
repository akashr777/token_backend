import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidClinicBookingStatus,
  isValidUuid,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { updateClinicBookingStatus } from '@/lib/clinics/team'

type RouteContext = {
  params: Promise<{ clinicId: string; bookingId: string }>
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId, bookingId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(bookingId)) return jsonError(400, 'Invalid bookingId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return jsonError(400, 'Request body must be a JSON object.')
  }
  const raw = body as Record<string, unknown>
  const status = raw.booking_status ?? raw.status
  if (!isValidClinicBookingStatus(status)) {
    return jsonError(400, 'booking_status must be a valid booking status.', {
      booking_status: 'Invalid booking status.',
    })
  }

  const result = await updateClinicBookingStatus(
    supabase,
    actor.data,
    clinicId,
    bookingId,
    status
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ booking: result.data }, 200)
}
