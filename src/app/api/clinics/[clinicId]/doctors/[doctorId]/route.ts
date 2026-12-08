import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid, validateUpdateDoctorInput } from '@/lib/clinics/validation'
import {
  getClinicDoctorById,
  resolveAuthenticatedActor,
  updateClinicDoctor,
} from '@/lib/clinics/service'

type RouteContext = { params: Promise<{ clinicId: string; doctorId: string }> }

export async function GET(_request: NextRequest, context: RouteContext) {
  const { clinicId, doctorId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }
  if (!isValidUuid(doctorId)) {
    return jsonError(400, 'Invalid doctorId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await getClinicDoctorById(supabase, actor.data, clinicId, doctorId)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ doctor: result.data }, 200)
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId, doctorId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }
  if (!isValidUuid(doctorId)) {
    return jsonError(400, 'Invalid doctorId UUID.')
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

  const parsed = validateUpdateDoctorInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await updateClinicDoctor(
    supabase,
    actor.data,
    clinicId,
    doctorId,
    parsed.data
  )
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ doctor: result.data }, 200)
}
