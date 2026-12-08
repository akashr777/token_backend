import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid, validateResubmitClinicInput } from '@/lib/clinics/validation'
import { resubmitClinicApplication, resolveAuthenticatedActor } from '@/lib/clinics/service'

type RouteContext = { params: Promise<{ clinicId: string }> }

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

  let body: unknown = {}
  const rawText = await request.text()
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText)
    } catch {
      return jsonError(400, 'Invalid JSON body.')
    }
  }

  const parsed = validateResubmitClinicInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const result = await resubmitClinicApplication(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 200)
}
