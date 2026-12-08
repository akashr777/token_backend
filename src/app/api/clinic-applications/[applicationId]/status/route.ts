import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { getGuestClinicApplicationStatus } from '@/lib/clinics/applications'

type RouteContext = { params: Promise<{ applicationId: string }> }

export async function GET(request: NextRequest, context: RouteContext) {
  const { applicationId } = await context.params
  if (!isValidUuid(applicationId)) {
    return jsonError(400, 'Invalid applicationId UUID.')
  }

  const token =
    request.nextUrl.searchParams.get('token') ??
    request.headers.get('x-application-token') ??
    null

  const supabase = await createClient()
  const result = await getGuestClinicApplicationStatus(supabase, applicationId, token)
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ application: result.data }, 200)
}
