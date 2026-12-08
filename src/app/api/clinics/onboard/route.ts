import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { resolveAuthenticatedActor, onboardClinicOwner } from '@/lib/clinics/service'
import { validateClinicOwnerOnboardingInput } from '@/lib/clinics/validation'

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }
  if (actor.data.role !== 'user') {
    return jsonError(403, 'Clinic owner onboarding is only available to patient accounts.')
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateClinicOwnerOnboardingInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await onboardClinicOwner(supabase, actor.data, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 201)
}
