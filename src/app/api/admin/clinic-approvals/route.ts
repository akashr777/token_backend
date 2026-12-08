import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import { serializeClinicApplicationForAdmin } from '@/lib/clinics/applications'

const ALLOWED_STATUSES = new Set(['pending', 'approved', 'rejected', 'all'])

export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) {
    return jsonError(actor.status, actor.message)
  }

  if (actor.data.role !== 'super_admin') {
    return jsonError(403, 'Only super_admin can view clinic approvals.')
  }

  const statusParam = request.nextUrl.searchParams.get('status') ?? 'pending'
  if (!ALLOWED_STATUSES.has(statusParam)) {
    return jsonError(400, 'status must be pending, approved, rejected, or all.')
  }

  let appQuery = supabase
    .from('clinic_applications')
    .select(
      'id, clinic_name, clinic_type, registration_number, phone_number, clinic_email, address, city, state, postal_code, opening_time, closing_time, avg_consultation_minutes, walkin_enabled, admin_full_name, admin_mobile_number, admin_email, status, rejection_reason, applicant_user_id, reviewed_by, reviewed_at, claimed_clinic_id, claimed_by_profile_id, claimed_at, submitted_at, updated_at'
    )
    .order('submitted_at', { ascending: false })
    .is('archived_at', null)

  let clinicQuery = supabase
    .from('clinics')
    .select(`
      *,
      owner:profiles!clinics_owner_id_fkey(id, full_name, mobile_number)
    `)
    .order('created_at', { ascending: false })
    .is('deleted_at', null)

  if (statusParam !== 'all') {
    appQuery = appQuery.eq('status', statusParam)
    clinicQuery = clinicQuery.eq('approval_status', statusParam)
  }

  const [appsRes, clinicsRes, appStatusesRes, clinicStatusesRes] = await Promise.all([
    appQuery,
    clinicQuery,
    supabase.from('clinic_applications').select('status, claimed_clinic_id').is('archived_at', null),
    supabase.from('clinics').select('id, approval_status').is('deleted_at', null),
  ])

  if (appsRes.error || clinicsRes.error) {
    return jsonError(500, 'Failed to fetch clinic approvals.')
  }

  const normalizedApps = (appsRes.data ?? []).map((row) =>
    serializeClinicApplicationForAdmin(row as Record<string, unknown>)
  )
  const claimedIds = new Set(
    normalizedApps
      .map((a) => a.claimed_clinic_id)
      .filter((id): id is string => typeof id === 'string')
  )

  // Avoid showing duplicate entries once a guest application has been claimed into clinics
  const normalizedClinics = (clinicsRes.data ?? [])
    .filter((c) => !claimedIds.has(String((c as { id?: string }).id ?? '')))
    .map((c) => ({
      ...(c as Record<string, unknown>),
      record_type: 'clinic' as const,
    }))

  const combined = [...normalizedApps, ...normalizedClinics].sort((a, b) => {
    const tA = new Date(String((a as { created_at?: string }).created_at ?? 0)).getTime()
    const tB = new Date(String((b as { created_at?: string }).created_at ?? 0)).getTime()
    return tB - tA
  })

  const allClaimedIds = new Set(
    (appStatusesRes.data ?? [])
      .map((row) => (row as { claimed_clinic_id?: string | null }).claimed_clinic_id)
      .filter((id): id is string => typeof id === 'string')
  )
  const counts = { pending: 0, approved: 0, rejected: 0, all: 0 }
  for (const row of appStatusesRes.data ?? []) {
    const status = (row as { status?: string }).status
    if (status === 'pending' || status === 'approved' || status === 'rejected') {
      counts[status] += 1
      counts.all += 1
    }
  }
  for (const row of clinicStatusesRes.data ?? []) {
    const rec = row as { id?: string; approval_status?: string }
    if (rec.id && allClaimedIds.has(rec.id)) continue
    if (
      rec.approval_status === 'pending' ||
      rec.approval_status === 'approved' ||
      rec.approval_status === 'rejected'
    ) {
      counts[rec.approval_status] += 1
      counts.all += 1
    }
  }

  return jsonOk({ clinics: combined, counts }, 200)
}
