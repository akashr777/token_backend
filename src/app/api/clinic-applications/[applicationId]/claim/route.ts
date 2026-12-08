import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { claimApprovedGuestClinicApplication } from '@/lib/clinics/applications'

type RouteContext = { params: Promise<{ applicationId: string }> }

export async function POST(_request: NextRequest, context: RouteContext) {
  const { applicationId } = await context.params
  if (!isValidUuid(applicationId)) {
    return jsonError(400, 'Invalid applicationId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await claimApprovedGuestClinicApplication(
    supabase,
    actor.data,
    applicationId
  )
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinic: result.data }, 200)
}
