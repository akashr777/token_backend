import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import {
  resubmitGuestClinicApplication,
  validateGuestResubmitInput,
} from '@/lib/clinics/applications'

type RouteContext = { params: Promise<{ applicationId: string }> }

export async function POST(request: NextRequest, context: RouteContext) {
  const { applicationId } = await context.params
  if (!isValidUuid(applicationId)) {
    return jsonError(400, 'Invalid applicationId UUID.')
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

  const parsed = validateGuestResubmitInput(body)
  if (!parsed.ok) {
    return jsonError(400, parsed.message, parsed.errors)
  }

  const tokenFromHeader = request.headers.get('x-application-token')
  const supabase = await createClient()
  const result = await resubmitGuestClinicApplication(supabase, applicationId, {
    ...parsed.data,
    status_token: parsed.data.status_token ?? tokenFromHeader,
  })
  if (!result.ok) {
    return jsonError(result.status, result.message, result.errors)
  }

  return jsonOk({ application: result.data }, 200)
}
