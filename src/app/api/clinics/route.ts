import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { validateCreateClinicInput } from '@/lib/clinics/validation'
import {
  createClinic,
  listManagedClinics,
  resolveAuthenticatedActor,
} from '@/lib/clinics/service'

export async function GET() {
  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await listManagedClinics(supabase, actor.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinics: result.data }, 200)
}

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }
  if (actor.data.role !== 'clinic_owner' && actor.data.role !== 'super_admin') {
    return jsonError(403, 'Use clinic owner onboarding to register your first clinic.')
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = validateCreateClinicInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await createClinic(supabase, actor.data, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 201)
}
