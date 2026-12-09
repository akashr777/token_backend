import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidDateText,
  isValidUuid,
  validateCreateSessionDateInput,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import {
  createClinicSessionDate,
  listClinicSessionDates,
} from '@/lib/clinics/team'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function GET(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')

  const sessionIdParam = request.nextUrl.searchParams.get('session_id')
  if (sessionIdParam !== null && !isValidUuid(sessionIdParam)) {
    return jsonError(400, 'session_id query param must be a valid UUID.')
  }
  const fromDate = request.nextUrl.searchParams.get('from')
  const toDate = request.nextUrl.searchParams.get('to')
  if (fromDate !== null && !isValidDateText(fromDate)) {
    return jsonError(400, 'from query param must be a valid date (YYYY-MM-DD).')
  }
  if (toDate !== null && !isValidDateText(toDate)) {
    return jsonError(400, 'to query param must be a valid date (YYYY-MM-DD).')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await listClinicSessionDates(supabase, actor.data, clinicId, {
    sessionId: sessionIdParam ?? undefined,
    fromDate: fromDate ?? undefined,
    toDate: toDate ?? undefined,
  })
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session_dates: result.data }, 200)
}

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

  const parsed = validateCreateSessionDateInput(body)
  if (!parsed.ok) return jsonError(400, parsed.message, parsed.errors)

  const result = await createClinicSessionDate(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ session_date: result.data }, 201)
}
