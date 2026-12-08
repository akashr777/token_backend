import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { isValidUuid } from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { serializeClinicApplicationForAdmin } from '@/lib/clinics/applications'

type RouteContext = { params: Promise<{ clinicId: string }> }

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) {
    return jsonError(400, 'Invalid clinicId UUID.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  if (actor.data.role !== 'super_admin') {
    return jsonError(403, 'Only super_admin can approve or reject clinics.')
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  if (typeof body !== 'object' || body === null) {
    return jsonError(400, 'Request body must be a JSON object.')
  }

  const { action, rejection_reason, record_type } = body as {
    action?: string
    rejection_reason?: string
    record_type?: 'application' | 'clinic'
  }

  if (action !== 'approve' && action !== 'reject') {
    return jsonError(400, 'Action must be either "approve" or "reject".')
  }

  if (action === 'reject' && typeof rejection_reason !== 'string') {
    return jsonError(400, 'rejection_reason is required when rejecting a clinic.')
  }

  if (action === 'reject' && rejection_reason && rejection_reason.trim().length > 500) {
    return jsonError(400, 'rejection_reason must be at most 500 characters.')
  }

  let targetType: 'application' | 'clinic' = record_type ?? 'clinic'
  if (!record_type) {
    const { data: appMatch } = await supabase
      .from('clinic_applications')
      .select('id')
      .eq('id', clinicId)
      .maybeSingle()
    targetType = appMatch ? 'application' : 'clinic'
  }

  let result
  if (targetType === 'application') {
    result =
      action === 'approve'
        ? await supabase.rpc('approve_clinic_application_request', {
            p_application_id: clinicId,
          })
        : await supabase.rpc('reject_clinic_application_request', {
            p_application_id: clinicId,
            p_rejection_reason: rejection_reason?.trim() || null,
          })
  } else {
    result =
      action === 'approve'
        ? await supabase.rpc('approve_clinic_application', {
            p_clinic_id: clinicId,
          })
        : await supabase.rpc('reject_clinic_application', {
            p_clinic_id: clinicId,
            p_rejection_reason: rejection_reason?.trim() || null,
          })
  }

  if (result.error) {
    const errorCode = result.error.code ?? ''
    const errorMessage = result.error.message
    if (errorCode === '42501' || errorMessage.includes('Only super_admin')) {
      return jsonError(403, errorMessage)
    }
    if (errorCode === 'P0002' || errorMessage.includes('not found')) {
      return jsonError(404, errorMessage)
    }
    if (errorCode === 'P0001' || errorMessage.includes('not in pending status')) {
      return jsonError(409, errorMessage)
    }
    return jsonError(500, `Failed to ${action} clinic: ${errorMessage}`)
  }

  const record = Array.isArray(result.data) ? result.data[0] : result.data
  if (!record || typeof record !== 'object') {
    return jsonError(500, 'Invalid response from approval action.')
  }

  if (targetType === 'application') {
    const appRow = record as Record<string, unknown>
    return jsonOk(
      {
        clinic: serializeClinicApplicationForAdmin(appRow),
      },
      200
    )
  }

  return jsonOk({ clinic: { ...(record as Record<string, unknown>), record_type: 'clinic' } }, 200)
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)
  if (actor.data.role !== 'super_admin') {
    return jsonError(403, 'Only super_admin can archive approved clinics.')
  }

  let body: unknown
  try { body = await request.json() } catch { return jsonError(400, 'Invalid JSON body.') }
  if (typeof body !== 'object' || body === null) return jsonError(400, 'Request body must be an object.')
  const input = body as { action?: unknown; confirm?: unknown; confirmation_name?: unknown; record_type?: unknown }
  if (input.action === 'deactivate' && input.record_type === 'clinic') {
    const { data, error } = await supabase.rpc('deactivate_approved_clinic', { p_clinic_id: clinicId })
    if (error) {
      if (error.code === '42501') return jsonError(403, error.message)
      if (error.code === 'P0002') return jsonError(404, error.message)
      return jsonError(500, `Failed to deactivate clinic: ${error.message}`)
    }
    return jsonOk({ clinic: data }, 200)
  }
  if (input.confirm !== true || typeof input.confirmation_name !== 'string') {
    return jsonError(400, 'Explicit confirmation and clinic name are required.')
  }
  if (input.record_type !== 'application' && input.record_type !== 'clinic') {
    return jsonError(400, 'record_type must be application or clinic.')
  }

  const { data, error } = await supabase.rpc('archive_approved_clinic_application', {
    p_record_id: clinicId,
    p_record_type: input.record_type,
    p_confirmation_name: input.confirmation_name,
  })
  if (error) {
    if (error.code === '42501') return jsonError(403, error.message)
    if (error.code === 'P0002') return jsonError(404, error.message)
    if (error.code === '22023') return jsonError(400, error.message)
    return jsonError(500, `Failed to archive clinic: ${error.message}`)
  }
  return jsonOk({ result: data }, 200)
}
