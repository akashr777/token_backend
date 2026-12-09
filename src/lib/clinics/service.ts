import type { SupabaseClient } from '@supabase/supabase-js'
import { isValidAppRole, type AppRole } from '../auth/roles.ts'
import { mapDatabaseError, type PostgresErrorLike } from '../http/db-errors.ts'
import { isValidUuid, type ClinicOwnerOnboardingInput } from './validation.ts'
import { serializeClinicApplicationForAdmin } from './applications.ts'
import type {
  ClinicRow,
  CreateClinicInput,
  CreateDoctorInput,
  DoctorRow,
  UpdateClinicInput,
  UpdateDoctorInput,
} from './types.ts'

export interface AuthenticatedActor {
  userId: string
  role: AppRole
}

export type ServiceResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; message: string; errors?: Record<string, string> }

export async function resolveAuthenticatedActor(
  supabase: SupabaseClient
): Promise<ServiceResult<AuthenticatedActor>> {
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()

  if (authError || !user) {
    return { ok: false, status: 401, message: 'Authentication required.' }
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id, role')
    .eq('id', user.id)
    .single()

  if (profileError || !profile) {
    return { ok: false, status: 403, message: 'User profile not found.' }
  }

  const role: AppRole = isValidAppRole(profile.role) ? profile.role : 'user'
  return { ok: true, status: 200, data: { userId: user.id, role } }
}

export async function isDoctorAssignedToClinic(
  supabase: SupabaseClient,
  clinicId: string,
  profileId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('doctors')
    .select('id')
    .eq('clinic_id', clinicId)
    .eq('profile_id', profileId)
    .eq('is_active', true)
    .limit(1)

  return !error && Array.isArray(data) && data.length > 0
}

export async function listManagedClinics(
  supabase: SupabaseClient,
  actor: AuthenticatedActor
): Promise<ServiceResult<ClinicRow[]>> {
  if (actor.role === 'super_admin') {
    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .order('created_at', { ascending: false })

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    return { ok: true, status: 200, data: (data ?? []) as ClinicRow[] }
  }

  if (actor.role === 'clinic_owner') {
    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .eq('owner_id', actor.userId)
      .order('created_at', { ascending: false })

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    return { ok: true, status: 200, data: (data ?? []) as ClinicRow[] }
  }

  if (actor.role === 'doctor') {
    const { data: assignments, error: assignErr } = await supabase
      .from('doctors')
      .select('clinic_id')
      .eq('profile_id', actor.userId)
      .eq('is_active', true)

    if (assignErr) {
      const mapped = mapDatabaseError(assignErr)
      return { ok: false, status: mapped.status, message: mapped.message }
    }

    const clinicIds = (assignments ?? []).map((a) => a.clinic_id).filter(Boolean)
    if (clinicIds.length === 0) {
      return { ok: true, status: 200, data: [] }
    }

    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .in('id', clinicIds)
      .order('created_at', { ascending: false })

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    return { ok: true, status: 200, data: (data ?? []) as ClinicRow[] }
  }

  return {
    ok: false,
    status: 403,
    message: 'You do not have permission to access clinic management.',
  }
}

export async function createClinic(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  input: CreateClinicInput
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'Only clinic owners or super admins can directly create clinics.',
    }
  }

  const effectiveOwnerId =
    actor.role === 'super_admin' && input.owner_id ? input.owner_id : actor.userId

  const approvalDefaults: Record<string, unknown> =
    actor.role === 'super_admin'
      ? {
          ...(input.is_active !== undefined ? { is_active: input.is_active } : {}),
        }
      : {
          approval_status: 'pending',
          is_active: false,
          rejection_reason: null,
          admin_otp_verified: false,
          otp_verified_at: null,
        }

  const payload: Record<string, unknown> = {
    clinic_name: input.clinic_name,
    owner_id: effectiveOwnerId,
    phone_number: input.phone_number,
    admin_mobile_number: input.admin_mobile_number ?? input.phone_number,
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.address !== undefined ? { address: input.address } : {}),
    ...(input.city !== undefined ? { city: input.city } : {}),
    ...(input.state !== undefined ? { state: input.state } : {}),
    ...approvalDefaults,
  }

  const { data, error } = await supabase
    .from('clinics')
    .insert(payload)
    .select('*')
    .single()

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  return { ok: true, status: 201, data: data as ClinicRow }
}

export async function onboardClinicOwner(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  input: ClinicOwnerOnboardingInput
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role !== 'user') {
    return {
      ok: false,
      status: 403,
      message: 'Clinic owner onboarding is only available to patient accounts.',
    }
  }

  const { data, error } = await supabase.rpc('register_clinic_owner', {
    p_clinic_name: input.clinic_name,
    p_phone_number: input.phone_number,
    p_email: input.email,
    p_address: input.address,
    p_city: input.city,
    p_state: input.state,
    ...(input.admin_mobile_number
      ? { p_admin_mobile_number: input.admin_mobile_number }
      : {}),
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const clinic = Array.isArray(data) ? data[0] : data
  if (!clinic || typeof clinic !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Clinic onboarding did not return a clinic record.',
    }
  }

  return {
    ok: true,
    status: 201,
    data: clinic as ClinicRow,
  }
}

export async function getManagedClinicById(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role === 'super_admin') {
    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .eq('id', clinicId)
      .maybeSingle()

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    if (!data) {
      return { ok: false, status: 404, message: 'Clinic not found.' }
    }
    return { ok: true, status: 200, data: data as ClinicRow }
  }

  if (actor.role === 'clinic_owner') {
    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .eq('id', clinicId)
      .eq('owner_id', actor.userId)
      .maybeSingle()

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    if (!data) {
      return { ok: false, status: 404, message: 'Clinic not found.' }
    }
    return { ok: true, status: 200, data: data as ClinicRow }
  }

  if (actor.role === 'doctor') {
    const assigned = await isDoctorAssignedToClinic(supabase, clinicId, actor.userId)
    if (!assigned) {
      return {
        ok: false,
        status: 403,
        message: 'Doctors cannot access clinics they are not assigned to.',
      }
    }

    const { data, error } = await supabase
      .from('clinics')
      .select('*')
      .eq('id', clinicId)
      .maybeSingle()

    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    if (!data) {
      return { ok: false, status: 404, message: 'Clinic not found.' }
    }
    return { ok: true, status: 200, data: data as ClinicRow }
  }

  return {
    ok: false,
    status: 403,
    message: 'You do not have permission to view this clinic.',
  }
}

export async function updateManagedClinic(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: UpdateClinicInput
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'Only clinic owners or super admins can update clinic details.',
    }
  }

  let query = supabase.from('clinics').update(input).eq('id', clinicId)
  if (actor.role === 'clinic_owner') {
    query = query.eq('owner_id', actor.userId)
  }

  const { data, error } = await query.select('*').maybeSingle()

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  if (!data) {
    return { ok: false, status: 404, message: 'Clinic not found or not owned by you.' }
  }

  return { ok: true, status: 200, data: data as ClinicRow }
}

export async function listClinicDoctors(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  options?: { isActive?: boolean }
): Promise<ServiceResult<DoctorRow[]>> {
  if (
    actor.role !== 'super_admin' &&
    actor.role !== 'clinic_owner' &&
    actor.role !== 'doctor'
  ) {
    return {
      ok: false,
      status: 403,
      message: 'You do not have permission to list clinic doctors.',
    }
  }

  if (actor.role === 'clinic_owner') {
    const owned = await getManagedClinicById(supabase, actor, clinicId)
    if (!owned.ok) {
      return { ok: false, status: owned.status, message: owned.message }
    }
  }

  if (actor.role === 'doctor') {
    const assigned = await isDoctorAssignedToClinic(supabase, clinicId, actor.userId)
    if (!assigned) {
      return {
        ok: false,
        status: 403,
        message: 'Doctors cannot access clinics they are not assigned to.',
      }
    }
  }

  let query = supabase
    .from('doctors')
    .select('*')
    .eq('clinic_id', clinicId)
    .order('created_at', { ascending: true })

  if (options?.isActive !== undefined) {
    query = query.eq('is_active', options.isActive)
  }

  const { data, error } = await query

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  return { ok: true, status: 200, data: (data ?? []) as DoctorRow[] }
}

function buildDoctorInsertPayload(clinicId: string, input: CreateDoctorInput) {
  const normalizedProfileId =
    typeof input.profile_id === 'string' ? input.profile_id.trim() : input.profile_id

  return {
    clinic_id: clinicId,
    full_name: input.full_name,
    ...(input.specialization !== undefined
      ? { specialization: input.specialization }
      : {}),
    ...(input.phone_number !== undefined ? { phone_number: input.phone_number } : {}),
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(normalizedProfileId !== undefined ? { profile_id: normalizedProfileId } : {}),
    ...(input.can_manage_queue !== undefined
      ? { can_manage_queue: input.can_manage_queue }
      : {}),
    ...(input.is_active !== undefined ? { is_active: input.is_active } : {}),
  }
}

async function validateDoctorProfileLink(
  supabase: SupabaseClient,
  profileId: string | null | undefined
): Promise<ServiceResult<null>> {
  if (profileId === undefined || profileId === null) {
    return { ok: true, status: 200, data: null }
  }

  const normalizedId = profileId.trim()
  if (!isValidUuid(normalizedId)) {
    return {
      ok: false,
      status: 400,
      message: 'Invalid doctor profile_id.',
      errors: { profile_id: 'profile_id must be a valid UUID.' },
    }
  }

  const clientWithRpc = supabase as SupabaseClient & {
    rpc?: (
      fn: string,
      args: Record<string, unknown>
    ) => Promise<{ data: unknown; error: PostgresErrorLike | null }>
  }

  let eligibility: string | null = null

  if (typeof clientWithRpc.rpc === 'function') {
    const { data, error } = await clientWithRpc.rpc('check_doctor_profile_eligibility', {
      p_profile_id: normalizedId,
    })
    if (error) {
      const mapped = mapDatabaseError(error)
      return { ok: false, status: mapped.status, message: mapped.message }
    }
    if (typeof data === 'string') {
      eligibility = data
    }
  }

  // Fallback for lightweight unit-test doubles without rpc()
  if (eligibility === null) {
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, role')
      .eq('id', normalizedId)
      .maybeSingle()

    if (profileError) {
      const mapped = mapDatabaseError(profileError)
      return { ok: false, status: mapped.status, message: mapped.message }
    }

    if (!profile) {
      eligibility = 'not_found'
    } else if (profile.role !== 'doctor') {
      eligibility = 'invalid_role'
    } else {
      eligibility = 'eligible'
    }
  }

  if (eligibility === 'not_found') {
    return {
      ok: false,
      status: 400,
      message: 'Referenced doctor profile does not exist.',
      errors: { profile_id: 'Doctor profile not found.' },
    }
  }

  if (eligibility !== 'eligible') {
    return {
      ok: false,
      status: 400,
      message: "Only profiles with role 'doctor' can be linked to a doctor record.",
      errors: { profile_id: "Profile must have role 'doctor'." },
    }
  }

  return { ok: true, status: 200, data: null }
}

async function ensureDoctorNotAlreadyAssignedToClinic(
  supabase: SupabaseClient,
  clinicId: string,
  profileId: string | null | undefined,
  excludeDoctorId?: string
): Promise<ServiceResult<null>> {
  if (!profileId) {
    return { ok: true, status: 200, data: null }
  }

  let query = supabase
    .from('doctors')
    .select('id')
    .eq('clinic_id', clinicId)
    .eq('profile_id', profileId.trim())
    .limit(1)

  if (excludeDoctorId) {
    query = query.neq('id', excludeDoctorId)
  }

  const { data, error } = await query
  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  if (Array.isArray(data) && data.length > 0) {
    return {
      ok: false,
      status: 409,
      message: 'This doctor profile is already assigned to this clinic.',
      errors: { profile_id: 'Doctor is already assigned to this clinic.' },
    }
  }

  return { ok: true, status: 200, data: null }
}

export function ensureClinicApprovedForOwnerMutation(
  actor: AuthenticatedActor,
  clinic: ClinicRow
): ServiceResult<null> {
  if (actor.role === 'super_admin') {
    return { ok: true, status: 200, data: null }
  }

  if (
    clinic.approval_status !== 'approved' ||
    clinic.is_active !== true ||
    clinic.admin_otp_verified === false
  ) {
    return {
      ok: false,
      status: 403,
      message:
        'Clinic must be approved by a Super Admin and activated via admin OTP verification before managing doctors or sessions.',
    }
  }

  return { ok: true, status: 200, data: null }
}

/**
 * Lists clinic applications submitted by the authenticated applicant (`owner_id = auth.uid()`).
 * Works across patient (`user`), `clinic_owner`, and `super_admin` accounts so pending/approved/rejected
 * status can be inspected before role promotion.
 */
export async function listMyClinicApplications(
  supabase: SupabaseClient,
  actor: AuthenticatedActor
): Promise<ServiceResult<Array<ClinicRow | ReturnType<typeof serializeClinicApplicationForAdmin>>>> {
  if (actor.role === 'doctor') {
    return {
      ok: false,
      status: 403,
      message: 'Doctor accounts cannot submit clinic owner applications.',
    }
  }

  const [clinicsRes, appsRes] = await Promise.all([
    supabase
      .from('clinics')
      .select('*')
      .eq('owner_id', actor.userId)
      .order('created_at', { ascending: false }),
    supabase
      .from('clinic_applications')
      .select(
        'id, clinic_name, clinic_type, registration_number, phone_number, clinic_email, address, city, state, postal_code, opening_time, closing_time, avg_consultation_minutes, walkin_enabled, admin_full_name, admin_mobile_number, admin_email, status, rejection_reason, applicant_user_id, reviewed_by, reviewed_at, claimed_clinic_id, claimed_by_profile_id, claimed_at, submitted_at, updated_at'
      )
      .order('submitted_at', { ascending: false }),
  ])

  if (clinicsRes.error) {
    const mapped = mapDatabaseError(clinicsRes.error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const ownedClinics = (clinicsRes.data ?? []).map((row) => ({
    ...(row as ClinicRow),
    record_type: 'clinic' as const,
  }))
  const ownedClinicIds = new Set(ownedClinics.map((c) => c.id))

  // Defense in depth: RLS already scopes clinic_applications to the
  // applicant / claim owner / verified-admin-mobile match (and super_admin
  // sees all), but re-filter server-side so a policy regression can never
  // leak other applicants' rows through this endpoint.
  let visibleAppRows: Array<Record<string, unknown>> = []
  if (!appsRes.error && Array.isArray(appsRes.data)) {
    const allRows = appsRes.data as Array<Record<string, unknown>>
    if (actor.role === 'super_admin') {
      visibleAppRows = allRows
    } else {
      let actorPhone: string | null = null
      let actorPhoneConfirmed = false
      try {
        const { data } = await supabase.auth.getUser()
        actorPhone = data.user?.phone ?? null
        actorPhoneConfirmed = Boolean(
          (data.user as { phone_confirmed_at?: string | null } | null)?.phone_confirmed_at
        )
      } catch {
        actorPhone = null
        actorPhoneConfirmed = false
      }

      const phoneDigitsMatch = (candidate: unknown): boolean => {
        if (!actorPhoneConfirmed || !actorPhone || typeof candidate !== 'string') {
          return false
        }
        const normalize = (value: string) => value.replace(/\D/g, '')
        const left = normalize(actorPhone)
        const right = normalize(candidate)
        if (!left || !right) return false
        return (
          left === right ||
          (left.length === 10 && right === `91${left}`) ||
          (right.length === 10 && left === `91${right}`)
        )
      }

      visibleAppRows = allRows.filter((row) => {
        if (row.applicant_user_id === actor.userId) return true
        if (row.claimed_by_profile_id === actor.userId) return true
        return (
          phoneDigitsMatch(row.admin_mobile_number) ||
          phoneDigitsMatch(row.admin_mobile_digits)
        )
      })
    }
  }

  const appRows = visibleAppRows
    .map((row) => serializeClinicApplicationForAdmin(row))
    .filter((app) => !app.claimed_clinic_id || !ownedClinicIds.has(app.claimed_clinic_id))

  const combined = [...appRows, ...ownedClinics].sort((a, b) => {
    const tA = new Date(String(a.created_at ?? 0)).getTime()
    const tB = new Date(String(b.created_at ?? 0)).getTime()
    return tB - tA
  })

  return { ok: true, status: 200, data: combined }
}

/**
 * Completes post-approval OTP activation for an approved clinic, promoting the applicant
 * from `user` to `clinic_owner` and activating the clinic inside PostgreSQL.
 */
export async function activateClinicAfterOtp(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role === 'doctor') {
    return {
      ok: false,
      status: 403,
      message: 'Doctor accounts cannot activate clinic owner applications.',
    }
  }

  const { data, error } = await supabase.rpc('complete_clinic_otp_activation', {
    p_clinic_id: clinicId,
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const clinic = Array.isArray(data) ? data[0] : data
  if (!clinic || typeof clinic !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Clinic OTP activation did not return a clinic record.',
    }
  }

  return { ok: true, status: 200, data: clinic as ClinicRow }
}

/**
 * Allows the clinic applicant (`user`), `clinic_owner`, or `super_admin` to resubmit
 * a rejected clinic application, returning it to `pending` review and clearing `rejection_reason`.
 */
export async function resubmitClinicApplication(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: UpdateClinicInput
): Promise<ServiceResult<ClinicRow>> {
  if (
    actor.role !== 'user' &&
    actor.role !== 'clinic_owner' &&
    actor.role !== 'super_admin'
  ) {
    return {
      ok: false,
      status: 403,
      message: 'Doctor accounts cannot resubmit clinic owner applications.',
    }
  }

  const { data, error } = await supabase.rpc('resubmit_clinic_application', {
    p_clinic_id: clinicId,
    p_clinic_name: input.clinic_name ?? null,
    p_phone_number: input.phone_number ?? null,
    p_email: input.email ?? null,
    p_address: input.address ?? null,
    p_city: input.city ?? null,
    p_state: input.state ?? null,
    ...(input.admin_mobile_number !== undefined
      ? { p_admin_mobile_number: input.admin_mobile_number }
      : {}),
  })

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const clinic = Array.isArray(data) ? data[0] : data
  if (!clinic || typeof clinic !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Clinic resubmission did not return a clinic record.',
    }
  }

  return { ok: true, status: 200, data: clinic as ClinicRow }
}

export async function addClinicDoctor(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  input: CreateDoctorInput
): Promise<ServiceResult<DoctorRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'Only clinic owners or super admins can add doctors.',
    }
  }

  const clinicCheck = await getManagedClinicById(supabase, actor, clinicId)
  if (!clinicCheck.ok) {
    return { ok: false, status: clinicCheck.status, message: clinicCheck.message }
  }

  const approvalCheck = ensureClinicApprovedForOwnerMutation(actor, clinicCheck.data)
  if (!approvalCheck.ok) {
    return { ok: false, status: approvalCheck.status, message: approvalCheck.message }
  }

  const profileCheck = await validateDoctorProfileLink(supabase, input.profile_id)
  if (!profileCheck.ok) {
    return profileCheck
  }

  const dupCheck = await ensureDoctorNotAlreadyAssignedToClinic(
    supabase,
    clinicId,
    input.profile_id
  )
  if (!dupCheck.ok) {
    return dupCheck
  }

  const { data, error } = await supabase
    .from('doctors')
    .insert(buildDoctorInsertPayload(clinicId, input))
    .select('*')
    .single()

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  return { ok: true, status: 201, data: data as DoctorRow }
}

export async function addClinicDoctors(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  inputs: CreateDoctorInput[]
): Promise<ServiceResult<DoctorRow[]>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'Only clinic owners or super admins can add doctors.',
    }
  }

  const clinicCheck = await getManagedClinicById(supabase, actor, clinicId)
  if (!clinicCheck.ok) {
    return { ok: false, status: clinicCheck.status, message: clinicCheck.message }
  }

  const approvalCheck = ensureClinicApprovedForOwnerMutation(actor, clinicCheck.data)
  if (!approvalCheck.ok) {
    return { ok: false, status: approvalCheck.status, message: approvalCheck.message }
  }

  const seenProfileIds = new Set<string>()
  for (const item of inputs) {
    if (item.profile_id) {
      const normalizedId = item.profile_id.trim()
      if (seenProfileIds.has(normalizedId)) {
        return {
          ok: false,
          status: 409,
          message: 'Duplicate doctor profile_id in batch request.',
          errors: { profile_id: 'Each doctor in a clinic must have a unique profile_id.' },
        }
      }
      seenProfileIds.add(normalizedId)
    }

    const profileCheck = await validateDoctorProfileLink(supabase, item.profile_id)
    if (!profileCheck.ok) {
      return profileCheck
    }

    const dupCheck = await ensureDoctorNotAlreadyAssignedToClinic(
      supabase,
      clinicId,
      item.profile_id
    )
    if (!dupCheck.ok) {
      return dupCheck
    }
  }

  const payloads = inputs.map((item) => buildDoctorInsertPayload(clinicId, item))
  const { data, error } = await supabase.from('doctors').insert(payloads).select('*')

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  return { ok: true, status: 201, data: (data ?? []) as DoctorRow[] }
}

export async function getClinicDoctorById(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  doctorId: string
): Promise<ServiceResult<DoctorRow>> {
  if (actor.role === 'clinic_owner') {
    const clinicCheck = await getManagedClinicById(supabase, actor, clinicId)
    if (!clinicCheck.ok) {
      return { ok: false, status: clinicCheck.status, message: clinicCheck.message }
    }
  } else if (actor.role === 'doctor') {
    const assigned = await isDoctorAssignedToClinic(supabase, clinicId, actor.userId)
    if (!assigned) {
      return {
        ok: false,
        status: 403,
        message: 'Doctors cannot access clinics they are not assigned to.',
      }
    }
  } else if (actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'You do not have permission to view doctor details.',
    }
  }

  const { data, error } = await supabase
    .from('doctors')
    .select('*')
    .eq('id', doctorId)
    .eq('clinic_id', clinicId)
    .maybeSingle()

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  if (!data) {
    return { ok: false, status: 404, message: 'Doctor not found in this clinic.' }
  }

  return { ok: true, status: 200, data: data as DoctorRow }
}

export async function updateClinicDoctor(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  clinicId: string,
  doctorId: string,
  input: UpdateDoctorInput
): Promise<ServiceResult<DoctorRow>> {
  if (actor.role !== 'clinic_owner' && actor.role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      message: 'Only clinic owners or super admins can update doctors.',
    }
  }

  const clinicCheck = await getManagedClinicById(supabase, actor, clinicId)
  if (!clinicCheck.ok) {
    return { ok: false, status: clinicCheck.status, message: clinicCheck.message }
  }

  const approvalCheck = ensureClinicApprovedForOwnerMutation(actor, clinicCheck.data)
  if (!approvalCheck.ok) {
    return { ok: false, status: approvalCheck.status, message: approvalCheck.message }
  }

  let normalizedInput = input
  if ('profile_id' in input) {
    const normalizedProfileId =
      typeof input.profile_id === 'string' ? input.profile_id.trim() : input.profile_id

    const profileCheck = await validateDoctorProfileLink(supabase, normalizedProfileId)
    if (!profileCheck.ok) {
      return profileCheck
    }

    const dupCheck = await ensureDoctorNotAlreadyAssignedToClinic(
      supabase,
      clinicId,
      normalizedProfileId,
      doctorId
    )
    if (!dupCheck.ok) {
      return dupCheck
    }

    normalizedInput = { ...input, profile_id: normalizedProfileId }
  }

  const { data, error } = await supabase
    .from('doctors')
    .update(normalizedInput)
    .eq('id', doctorId)
    .eq('clinic_id', clinicId)
    .select('*')
    .maybeSingle()

  if (error) {
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  if (!data) {
    return { ok: false, status: 404, message: 'Doctor not found in this clinic.' }
  }

  return { ok: true, status: 200, data: data as DoctorRow }
}
