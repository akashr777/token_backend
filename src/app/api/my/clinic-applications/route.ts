import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  listMyClinicApplications,
  resolveAuthenticatedActor,
} from '@/lib/clinics/service'

export async function GET() {
  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  const result = await listMyClinicApplications(supabase, actor.data)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ clinics: result.data }, 200)
}
