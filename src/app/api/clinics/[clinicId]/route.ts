import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid, validateUpdateClinicInput } from '@/lib/clinics/validation'
import {
  getManagedClinicById,
  resolveAuthenticatedActor,
  updateManagedClinic,
} from '@/lib/clinics/service'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function GET(_request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await getManagedClinicById(supabase, actor.data, clinicId)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 200)
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateUpdateClinicInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await updateManagedClinic(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 200)
}
