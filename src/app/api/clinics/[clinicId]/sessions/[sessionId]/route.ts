import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidUuid,
  validateUpdateDoctorSessionInput,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import {
  deleteClinicSession,
  updateClinicSession,
} from '@/lib/clinics/team'

type RouteContext = {
  params: Promise<{ clinicId: string; sessionId: string }>
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId, sessionId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(sessionId)) return jsonError(400, 'Invalid sessionId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateUpdateDoctorSessionInput(body)
  if (!parsed.ok) return jsonError(400, parsed.message, parsed.errors)

  const result = await updateClinicSession(
    supabase,
    actor.data,
    clinicId,
    sessionId,
    parsed.data
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session: result.data }, 200)
}

export async function DELETE(_request: NextRequest, context: RouteContext) {
  const { clinicId, sessionId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')
  if (!isValidUuid(sessionId)) return jsonError(400, 'Invalid sessionId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await deleteClinicSession(supabase, actor.data, clinicId, sessionId)
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session: result.data }, 200)
}
