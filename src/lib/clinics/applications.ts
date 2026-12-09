import type { SupabaseClient } from '@supabase/supabase-js'
import { mapDatabaseError } from '../http/db-errors.ts'
import type { ApprovalStatus, ClinicRow } from './types.ts'
import type { AuthenticatedActor, ServiceResult } from './service.ts'
import type { ValidationResult } from './validation.ts'

export interface ClinicApplicationRow {
  id: string
  clinic_name: string
  clinic_type: string | null
  registration_number: string | null
  phone_number: string
  clinic_email: string | null
  address: string | null
  city: string | null
  state: string | null
  postal_code: string | null
  opening_time: string | null
  closing_time: string | null
  avg_consultation_minutes: number
  walkin_enabled: boolean
  admin_full_name: string
  admin_mobile_number: string
  admin_email: string | null
  status: ApprovalStatus
  rejection_reason: string | null
  claimed_clinic_id: string | null
  claimed_at: string | null
  submitted_at: string
  updated_at?: string | null
}

export interface ClinicApplicationReceipt {
  id: string
  clinic_name: string
  status: ApprovalStatus
  admin_full_name: string
  admin_mobile_number: string
  submitted_at: string
  status_token: string
}

export interface PublicClinicApplicationInput {
  clinic_name: string
  phone_number: string
  admin_full_name: string
  admin_mobile_number: string
  clinic_email?: string | null
  admin_email?: string | null
  clinic_type?: string | null
  registration_number?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  postal_code?: string | null
  opening_time?: string | null
  closing_time?: string | null
  avg_consultation_minutes?: number
  walkin_enabled?: boolean
}

export interface GuestApplicationResubmitInput {
  status_token?: string | null
  clinic_name?: string
  phone_number?: string
  admin_full_name?: string
  admin_mobile_number?: string
  clinic_email?: string | null
  admin_email?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_ALLOWED_REGEX = /^[+\d][\d\s\-().]{6,19}$/

const PROTECTED_APPLICATION_FIELDS = [
  'status',
  'approval_status',
  'is_active',
  'rejection_reason',
  'status_token_hash',
  'reviewed_by',
  'reviewed_at',
  'claimed_clinic_id',
  'claimed_by_profile_id',
  'claimed_at',
  'owner_id',
  'applicant_user_id',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeOptionalString(
  value: unknown,
  field: string,
  maxLen: number,
  errors: Record<string, string>
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    errors[field] = `${field} must be a string.`
    return undefined
  }
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > maxLen) {
    errors[field] = `${field} must be at most ${maxLen} characters.`
    return undefined
  }
  return trimmed
}

function validatePhone(
  value: unknown,
  field: string,
  required: boolean,
  minDigits: number,
  errors: Record<string, string>
): string | undefined {
  if (value === undefined || value === null) {
    if (required) errors[field] = `${field} is required.`
    return undefined
  }
  if (typeof value !== 'string') {
    errors[field] = `${field} must be a string.`
    return undefined
  }
  const trimmed = value.trim()
  if (!trimmed) {
    if (required) errors[field] = `${field} is required.`
    return undefined
  }
  const digits = trimmed.replace(/\D/g, '')
  if (!PHONE_ALLOWED_REGEX.test(trimmed) || digits.length < minDigits || digits.length > 15) {
    errors[field] = `${field} must be a valid mobile or phone number (${minDigits} to 15 digits).`
    return undefined
  }
  return trimmed
}

function validateEmail(
  value: unknown,
  field: string,
  errors: Record<string, string>
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    errors[field] = `${field} must be a string.`
    return undefined
  }
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > 254 || !EMAIL_REGEX.test(trimmed)) {
    errors[field] = `${field} must be a valid email address.`
    return undefined
  }
  return trimmed.toLowerCase()
}

export function normalizeApplicationPhoneDigits(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  if (digits.length === 10) return `91${digits}`
  return digits
}

export function validatePublicClinicApplicationInput(
  raw: unknown
): ValidationResult<PublicClinicApplicationInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}

  // Honeypot anti-bot check
  if (typeof raw.website === 'string' && raw.website.trim().length > 0) {
    return {
      ok: false,
      message: 'Submission rejected.',
      errors: { website: 'Unexpected automated submission detected.' },
    }
  }

  for (const field of PROTECTED_APPLICATION_FIELDS) {
    if (field in raw) {
      errors[field] = `${field} cannot be supplied by applicants.`
    }
  }

  let clinicName = ''
  if (typeof raw.clinic_name !== 'string' || !raw.clinic_name.trim()) {
    errors.clinic_name = 'clinic_name is required.'
  } else {
    clinicName = raw.clinic_name.trim()
    if (clinicName.length < 2 || clinicName.length > 120) {
      errors.clinic_name = 'clinic_name must be between 2 and 120 characters.'
    }
  }

  const phoneNumber = validatePhone(raw.phone_number, 'phone_number', true, 7, errors)

  let adminFullName = ''
  if (typeof raw.admin_full_name !== 'string' || !raw.admin_full_name.trim()) {
    errors.admin_full_name = 'admin_full_name is required.'
  } else {
    adminFullName = raw.admin_full_name.trim()
    if (adminFullName.length < 2 || adminFullName.length > 120) {
      errors.admin_full_name = 'admin_full_name must be between 2 and 120 characters.'
    }
  }

  const adminMobile = validatePhone(
    raw.admin_mobile_number,
    'admin_mobile_number',
    true,
    10,
    errors
  )

  const clinicEmail = validateEmail(raw.clinic_email, 'clinic_email', errors)
  const adminEmail = validateEmail(raw.admin_email, 'admin_email', errors)
  const clinicType = normalizeOptionalString(raw.clinic_type, 'clinic_type', 100, errors)
  const registrationNumber = normalizeOptionalString(
    raw.registration_number,
    'registration_number',
    80,
    errors
  )
  const address = normalizeOptionalString(raw.address, 'address', 300, errors)
  const city = normalizeOptionalString(raw.city, 'city', 100, errors)
  const state = normalizeOptionalString(raw.state, 'state', 100, errors)
  const postalCode = normalizeOptionalString(raw.postal_code, 'postal_code', 20, errors)
  const openingTime = normalizeOptionalString(raw.opening_time, 'opening_time', 20, errors)
  const closingTime = normalizeOptionalString(raw.closing_time, 'closing_time', 20, errors)

  let avgConsult: number | undefined
  if (raw.avg_consultation_minutes !== undefined) {
    if (
      typeof raw.avg_consultation_minutes !== 'number' ||
      !Number.isInteger(raw.avg_consultation_minutes) ||
      raw.avg_consultation_minutes < 5 ||
      raw.avg_consultation_minutes > 120
    ) {
      errors.avg_consultation_minutes =
        'avg_consultation_minutes must be an integer between 5 and 120.'
    } else {
      avgConsult = raw.avg_consultation_minutes
    }
  }

  let walkinEnabled: boolean | undefined
  if (raw.walkin_enabled !== undefined) {
    if (typeof raw.walkin_enabled !== 'boolean') {
      errors.walkin_enabled = 'walkin_enabled must be a boolean.'
    } else {
      walkinEnabled = raw.walkin_enabled
    }
  }

  if (Object.keys(errors).length > 0 || !phoneNumber || !adminMobile) {
    return { ok: false, message: 'Invalid clinic application data.', errors }
  }

  return {
    ok: true,
    data: {
      clinic_name: clinicName,
      phone_number: phoneNumber,
      admin_full_name: adminFullName,
      admin_mobile_number: adminMobile,
      ...(clinicEmail !== undefined ? { clinic_email: clinicEmail } : {}),
      ...(adminEmail !== undefined ? { admin_email: adminEmail } : {}),
      ...(clinicType !== undefined ? { clinic_type: clinicType } : {}),
      ...(registrationNumber !== undefined
        ? { registration_number: registrationNumber }
        : {}),
      ...(address !== undefined ? { address } : {}),
      ...(city !== undefined ? { city } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(postalCode !== undefined ? { postal_code: postalCode } : {}),
      ...(openingTime !== undefined ? { opening_time: openingTime } : {}),
      ...(closingTime !== undefined ? { closing_time: closingTime } : {}),
      ...(avgConsult !== undefined ? { avg_consultation_minutes: avgConsult } : {}),
      ...(walkinEnabled !== undefined ? { walkin_enabled: walkinEnabled } : {}),
    },
  }
}

export function validateGuestResubmitInput(
  raw: unknown
): ValidationResult<GuestApplicationResubmitInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}
  for (const field of PROTECTED_APPLICATION_FIELDS) {
    if (field in raw) {
      errors[field] = `${field} cannot be modified via resubmission.`
    }
  }

  const out: GuestApplicationResubmitInput = {}

  if (raw.status_token !== undefined) {
    out.status_token = normalizeOptionalString(raw.status_token, 'status_token', 128, errors)
  }
  if (raw.clinic_name !== undefined) {
    if (typeof raw.clinic_name !== 'string' || !raw.clinic_name.trim()) {
      errors.clinic_name = 'clinic_name cannot be empty.'
    } else if (raw.clinic_name.trim().length < 2 || raw.clinic_name.trim().length > 120) {
      errors.clinic_name = 'clinic_name must be between 2 and 120 characters.'
    } else {
      out.clinic_name = raw.clinic_name.trim()
    }
  }
  if (raw.phone_number !== undefined) {
    const phone = validatePhone(raw.phone_number, 'phone_number', true, 7, errors)
    if (phone) out.phone_number = phone
  }
  if (raw.admin_full_name !== undefined) {
    if (typeof raw.admin_full_name !== 'string' || !raw.admin_full_name.trim()) {
      errors.admin_full_name = 'admin_full_name cannot be empty.'
    } else if (
      raw.admin_full_name.trim().length < 2 ||
      raw.admin_full_name.trim().length > 120
    ) {
      errors.admin_full_name = 'admin_full_name must be between 2 and 120 characters.'
    } else {
      out.admin_full_name = raw.admin_full_name.trim()
    }
  }
  if (raw.admin_mobile_number !== undefined) {
    const adminMobile = validatePhone(
      raw.admin_mobile_number,
      'admin_mobile_number',
      true,
      10,
      errors
    )
    if (adminMobile) out.admin_mobile_number = adminMobile
  }
  if (raw.clinic_email !== undefined) {
    const email = validateEmail(raw.clinic_email, 'clinic_email', errors)
    if (email !== undefined) out.clinic_email = email
  }
  if (raw.admin_email !== undefined) {
    const email = validateEmail(raw.admin_email, 'admin_email', errors)
    if (email !== undefined) out.admin_email = email
  }
  if (raw.address !== undefined) {
    const address = normalizeOptionalString(raw.address, 'address', 300, errors)
    if (address !== undefined) out.address = address
  }
  if (raw.city !== undefined) {
    const city = normalizeOptionalString(raw.city, 'city', 100, errors)
    if (city !== undefined) out.city = city
  }
  if (raw.state !== undefined) {
    const state = normalizeOptionalString(raw.state, 'state', 100, errors)
    if (state !== undefined) out.state = state
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid resubmission data.', errors }
  }

  return { ok: true, data: out }
}

async function invokeSubmitClinicApplicationRpc(
  supabase: SupabaseClient,
  input: PublicClinicApplicationInput
): Promise<ServiceResult<ClinicApplicationReceipt>> {
  const { data, error } = await supabase.rpc('submit_clinic_application', {
    p_clinic_name: input.clinic_name,
    p_phone_number: input.phone_number,
    p_admin_full_name: input.admin_full_name,
    p_admin_mobile_number: input.admin_mobile_number,
    p_clinic_email: input.clinic_email ?? null,
    p_admin_email: input.admin_email ?? null,
    p_clinic_type: input.clinic_type ?? null,
    p_registration_number: input.registration_number ?? null,
    p_address: input.address ?? null,
    p_city: input.city ?? null,
    p_state: input.state ?? null,
    p_postal_code: input.postal_code ?? null,
    p_opening_time: input.opening_time ?? null,
    p_closing_time: input.closing_time ?? null,
    p_avg_consultation_minutes: input.avg_consultation_minutes ?? 12,
    p_walkin_enabled: input.walkin_enabled ?? true,
  })

  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        status: 409,
        message:
          error.message ||
          'An active clinic or pending application already exists for this admin mobile number.',
      }
    }
    if (error.code === 'P0001') {
      return {
        ok: false,
        status: 429,
        message:
          error.message ||
          'Too many clinic applications submitted recently. Please wait before trying again.',
      }
    }
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Clinic application submission did not return a receipt.',
    }
  }

  return { ok: true, status: 201, data: row as ClinicApplicationReceipt }
}

/**
 * Unauthenticated guest clinic application submission (status = 'pending').
 * No clinic record is created and no role is promoted until Super Admin approval
 * followed by OTP login matching the registered admin mobile number.
 */
export async function submitGuestClinicApplication(
  supabase: SupabaseClient,
  input: PublicClinicApplicationInput
): Promise<ServiceResult<ClinicApplicationReceipt>> {
  return invokeSubmitClinicApplicationRpc(supabase, input)
}

/**
 * Authenticated clinic application submission.
 * The applicant identity and verified admin mobile are derived server-side
 * from the Supabase session inside submit_clinic_application.
 * No clinic row is created and no role is promoted here.
 */
export async function submitAuthenticatedClinicApplication(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  input: PublicClinicApplicationInput
): Promise<ServiceResult<ClinicApplicationReceipt>> {
  if (actor.role === 'doctor') {
    return {
      ok: false,
      status: 403,
      message: 'Doctor accounts cannot submit clinic owner applications.',
    }
  }
  return invokeSubmitClinicApplicationRpc(supabase, input)
}

export async function getGuestClinicApplicationStatus(
  supabase: SupabaseClient,
  applicationId: string,
  statusToken?: string | null
): Promise<ServiceResult<ClinicApplicationRow>> {
  const { data, error } = await supabase.rpc('get_clinic_application_status', {
    p_application_id: applicationId,
    p_status_token: statusToken ?? null,
  })

  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        status: 409,
        message:
          error.message ||
          'An active clinic or pending application already exists for this admin mobile number.',
      }
    }
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return { ok: false, status: 404, message: 'Clinic application not found.' }
  }

  return { ok: true, status: 200, data: row as ClinicApplicationRow }
}

export async function resubmitGuestClinicApplication(
  supabase: SupabaseClient,
  applicationId: string,
  input: GuestApplicationResubmitInput
): Promise<ServiceResult<ClinicApplicationRow>> {
  const { data, error } = await supabase.rpc('resubmit_guest_clinic_application', {
    p_application_id: applicationId,
    p_status_token: input.status_token ?? null,
    p_clinic_name: input.clinic_name ?? null,
    p_phone_number: input.phone_number ?? null,
    p_admin_full_name: input.admin_full_name ?? null,
    p_admin_mobile_number: input.admin_mobile_number ?? null,
    p_clinic_email: input.clinic_email ?? null,
    p_admin_email: input.admin_email ?? null,
    p_address: input.address ?? null,
    p_city: input.city ?? null,
    p_state: input.state ?? null,
  })

  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        status: 409,
        message:
          error.message ||
          'An active clinic or pending application already exists for this admin mobile number.',
      }
    }
    const mapped = mapDatabaseError(error)
    return { ok: false, status: mapped.status, message: mapped.message }
  }

  const row = Array.isArray(data) ? data[0] : data
  if (!row || typeof row !== 'object') {
    return {
      ok: false,
      status: 500,
      message: 'Clinic application resubmission did not return a record.',
    }
  }

  return { ok: true, status: 200, data: row as ClinicApplicationRow }
}

export async function claimApprovedGuestClinicApplication(
  supabase: SupabaseClient,
  actor: AuthenticatedActor,
  applicationId: string
): Promise<ServiceResult<ClinicRow>> {
  if (actor.role === 'doctor') {
    return {
      ok: false,
      status: 403,
      message: 'Doctor accounts cannot claim clinic owner applications.',
    }
  }

  const { data, error } = await supabase.rpc('claim_approved_clinic_application', {
    p_application_id: applicationId,
  })

  if (error) {
    if (error.code === '23505') {
      return {
        ok: false,
        status: 409,
        message:
          error.message ||
          'An active clinic or pending application already exists for this admin mobile number.',
      }
    }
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

export function serializeClinicApplicationForAdmin(row: Record<string, unknown>) {
  const claimedClinicId =
    typeof row.claimed_clinic_id === 'string' ? row.claimed_clinic_id : null
  const isActivated = Boolean(claimedClinicId)

  return {
    id: row.id,
    record_type: 'application' as const,
    clinic_name: row.clinic_name,
    clinic_type: row.clinic_type ?? null,
    registration_number: row.registration_number ?? null,
    owner_id: row.applicant_user_id ?? row.claimed_by_profile_id ?? row.id,
    phone_number: row.phone_number,
    clinic_email: row.clinic_email ?? null,
    admin_full_name: row.admin_full_name ?? 'Clinic Applicant',
    admin_mobile_number: row.admin_mobile_number,
    admin_email: row.admin_email ?? null,
    email: row.clinic_email ?? row.admin_email ?? null,
    address: row.address ?? null,
    city: row.city ?? null,
    state: row.state ?? null,
    postal_code: row.postal_code ?? null,
    opening_time: row.opening_time ?? null,
    closing_time: row.closing_time ?? null,
    avg_consultation_minutes:
      typeof row.avg_consultation_minutes === 'number'
        ? row.avg_consultation_minutes
        : null,
    walkin_enabled:
      typeof row.walkin_enabled === 'boolean' ? row.walkin_enabled : null,
    is_active: isActivated,
    approval_status: row.status,
    rejection_reason: row.rejection_reason ?? null,
    admin_otp_verified: isActivated,
    otp_verified_at: row.claimed_at ?? null,
    claimed_clinic_id: claimedClinicId,
    submitted_at: row.submitted_at ?? null,
    reviewed_at: row.reviewed_at ?? null,
    claimed_at: row.claimed_at ?? null,
    created_at: row.submitted_at,
    updated_at: row.updated_at ?? null,
    owner: {
      id: String(row.applicant_user_id ?? row.id),
      full_name: row.admin_full_name ?? 'Clinic Applicant',
      mobile_number: row.admin_mobile_number ?? null,
    },
  }
}
