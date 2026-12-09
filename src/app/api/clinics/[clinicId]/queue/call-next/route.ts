import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { callNextClinicToken } from '@/lib/clinics/team'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function POST(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return jsonError(400, 'Request body must be a JSON object.')
  }
  const sessionDateId = (body as Record<string, unknown>).session_date_id
  if (!isValidUuid(sessionDateId)) {
    return jsonError(400, 'session_date_id must be a valid UUID.', {
      session_date_id: 'session_date_id must be a valid UUID.',
    })
  }

  const result = await callNextClinicToken(
    supabase,
    actor.data,
    clinicId,
    sessionDateId.trim()
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ queue: result.data }, 200)
}
