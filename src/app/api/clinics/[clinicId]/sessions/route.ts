import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidUuid,
  validateCreateDoctorSessionInput,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import {
  createClinicSession,
  listClinicSessions,
} from '@/lib/clinics/team'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function GET(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }

  const doctorIdParam = request.nextUrl.searchParams.get('doctor_id')
  if (doctorIdParam !== null && !isValidUuid(doctorIdParam)) {
    return jsonError(400, 'doctor_id query param must be a valid UUID.')
  }
  const isActiveParam = request.nextUrl.searchParams.get('is_active')
  let isActiveFilter: boolean | undefined
  if (isActiveParam !== null) {
    if (isActiveParam === 'true') isActiveFilter = true
    else if (isActiveParam === 'false') isActiveFilter = false
    else return jsonError(400, 'is_active query param must be "true" or "false".')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await listClinicSessions(supabase, actor.data, clinicId, {
    doctorId: doctorIdParam ?? undefined,
    isActive: isActiveFilter,
  })
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ sessions: result.data }, 200)
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateCreateDoctorSessionInput(body)
  if (!parsed.ok) return jsonError(400, parsed.message, parsed.errors)

  const result = await createClinicSession(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session: result.data }, 201)
}
