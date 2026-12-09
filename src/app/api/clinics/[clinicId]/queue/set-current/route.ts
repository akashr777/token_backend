import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { setClinicCurrentToken } from '@/lib/clinics/team'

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
  const raw = body as Record<string, unknown>
  if (!isValidUuid(raw.session_date_id)) {
    return jsonError(400, 'session_date_id must be a valid UUID.', {
      session_date_id: 'session_date_id must be a valid UUID.',
    })
  }
  const currentToken = raw.current_token
  if (
    typeof currentToken !== 'number' ||
    !Number.isInteger(currentToken) ||
    currentToken < 0
  ) {
    return jsonError(400, 'current_token must be a non-negative integer.', {
      current_token: 'current_token must be a non-negative integer.',
    })
  }

  const result = await setClinicCurrentToken(
    supabase,
    actor.data,
    clinicId,
    (raw.session_date_id as string).trim(),
    currentToken
  )
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ queue: result.data }, 200)
}
