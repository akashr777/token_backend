import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidUuid,
  validateCreateDoctorInput,
} from '@/lib/clinics/validation'
import type { CreateDoctorInput } from '@/lib/clinics/types'
import {
  addClinicDoctor,
  addClinicDoctors,
  listClinicDoctors,
  resolveAuthenticatedActor,
} from '@/lib/clinics/service'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function GET(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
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
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await listClinicDoctors(supabase, actor.data, clinicId, {
    isActive: isActiveFilter,
  })
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ doctors: result.data }, 200)
}

export async function POST(request: NextRequest, context: RouteContext) {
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

  // Support adding multiple doctors in one call ({ doctors: [...] }) or a single doctor object
  if (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    'doctors' in body
  ) {
    const rawList = (body as { doctors?: unknown }).doctors
    if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > 50) {
      return jsonError(
        400,
        'doctors must be a non-empty array with at most 50 entries.'
      )
    }

    const validated: CreateDoctorInput[] = []
    for (let i = 0; i < rawList.length; i++) {
      const check = validateCreateDoctorInput(rawList[i])
      if (!check.ok) {
        return jsonError(
          400,
          `Invalid doctor at index ${i}: ${check.message}`,
          check.errors
        )
      }
      validated.push(check.data)
    }

    const result = await addClinicDoctors(supabase, actor.data, clinicId, validated)
    if (!result.ok) {
      return jsonError(result.status, result.message, result.errors)
    }

    return jsonOk({ doctors: result.data }, 201)
  }

  const parsed = validateCreateDoctorInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await addClinicDoctor(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ doctor: result.data }, 201)
}
