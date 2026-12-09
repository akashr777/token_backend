import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidUuid,
  validateUpdateSessionDateInput,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import {
  deleteClinicSessionDate,
  updateClinicSessionDate,
} from '@/lib/clinics/team'

type RouteContext = {
  params: Promise<{ clinicId: string; sessionDateId: string }>
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId, sessionDateId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(sessionDateId)) return jsonError(400, 'Invalid sessionDateId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateUpdateSessionDateInput(body)
  if (!parsed.ok) return jsonError(400, parsed.message, parsed.errors)

  const result = await updateClinicSessionDate(
    supabase,
    actor.data,
    clinicId,
    sessionDateId,
    parsed.data
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session_date: result.data }, 200)
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  const { clinicId, sessionDateId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(sessionDateId)) return jsonError(400, 'Invalid sessionDateId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await deleteClinicSessionDate(
    supabase,
    actor.data,
    clinicId,
    sessionDateId
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session_date: result.data }, 200)
}
