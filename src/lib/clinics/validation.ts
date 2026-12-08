import type {
  CreateClinicInput,
  CreateDoctorInput,
  UpdateClinicInput,
  UpdateDoctorInput,
} from './types.ts'

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; errors: Record<string, string> }

export interface ClinicOwnerOnboardingInput {
  clinic_name: string
  phone_number: string
  admin_mobile_number?: string
  email: string
  address: string
  city: string
  state: string
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_ALLOWED_REGEX = /^[+\d][\d\s\-().]{6,19}$/

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim())
}

function normalizeOptionalText(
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

function validatePhoneText(
  value: unknown,
  field: string,
  required: boolean,
  errors: Record<string, string>
): string | null | undefined {
  if (value === undefined) {
    if (required) errors[field] = `${field} is required.`
    return undefined
  }
  if (value === null) {
    if (required) errors[field] = `${field} is required.`
    return required ? undefined : null
  }
  if (typeof value !== 'string') {
    errors[field] = `${field} must be a string.`
    return undefined
  }
  const trimmed = value.trim()
  if (!trimmed) {
    if (required) errors[field] = `${field} is required.`
    return required ? undefined : null
  }
  const digitCount = trimmed.replace(/\D/g, '').length
  if (!PHONE_ALLOWED_REGEX.test(trimmed) || digitCount < 7 || digitCount > 15) {
    errors[field] = `${field} must be a valid phone number (7 to 15 digits).`
    return undefined
  }
  return trimmed
}

function validateEmailText(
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateCreateClinicInput(
  raw: unknown
): ValidationResult<CreateClinicInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}

  let clinicName = ''
  if (typeof raw.clinic_name !== 'string' || !raw.clinic_name.trim()) {
    errors.clinic_name = 'clinic_name is required.'
  } else {
    clinicName = raw.clinic_name.trim()
    if (clinicName.length < 2 || clinicName.length > 120) {
      errors.clinic_name = 'clinic_name must be between 2 and 120 characters.'
    }
  }

  const phoneNumber = validatePhoneText(raw.phone_number, 'phone_number', true, errors)
  const email = validateEmailText(raw.email, 'email', errors)
  const address = normalizeOptionalText(raw.address, 'address', 300, errors)
  const city = normalizeOptionalText(raw.city, 'city', 100, errors)
  const state = normalizeOptionalText(raw.state, 'state', 100, errors)

  if ('approval_status' in raw) {
    errors.approval_status = 'approval_status cannot be set via this endpoint.'
  }

  if ('rejection_reason' in raw) {
    errors.rejection_reason = 'rejection_reason cannot be set via this endpoint.'
  }

  if ('admin_otp_verified' in raw) {
    errors.admin_otp_verified = 'admin_otp_verified cannot be set via this endpoint.'
  }

  if ('otp_verified_at' in raw) {
    errors.otp_verified_at = 'otp_verified_at cannot be set via this endpoint.'
  }

  const adminMobileNumber = validatePhoneText(
    raw.admin_mobile_number,
    'admin_mobile_number',
    false,
    errors
  )

  let isActive: boolean | undefined
  if (raw.is_active !== undefined) {
    if (typeof raw.is_active !== 'boolean') {
      errors.is_active = 'is_active must be a boolean.'
    } else {
      isActive = raw.is_active
    }
  }

  let ownerId: string | undefined
  if (raw.owner_id !== undefined) {
    if (!isValidUuid(raw.owner_id)) {
      errors.owner_id = 'owner_id must be a valid UUID.'
    } else {
      ownerId = raw.owner_id.trim()
    }
  }

  if (Object.keys(errors).length > 0 || !phoneNumber) {
    return { ok: false, message: 'Invalid clinic data.', errors }
  }

  return {
    ok: true,
    data: {
      clinic_name: clinicName,
      phone_number: phoneNumber,
      ...(adminMobileNumber !== undefined ? { admin_mobile_number: adminMobileNumber } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(city !== undefined ? { city } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(isActive !== undefined ? { is_active: isActive } : {}),
      ...(ownerId !== undefined ? { owner_id: ownerId } : {}),
    },
  }
}

export function validateClinicOwnerOnboardingInput(
  raw: unknown
): ValidationResult<ClinicOwnerOnboardingInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}
  if ('owner_id' in raw) {
    errors.owner_id = 'owner_id is assigned from your authenticated account.'
  }
  if ('is_active' in raw) {
    errors.is_active = 'Clinic status is assigned by the onboarding process.'
  }
  if ('approval_status' in raw) {
    errors.approval_status = 'Clinic approval status cannot be supplied by the applicant.'
  }
  if ('admin_otp_verified' in raw || 'otp_verified_at' in raw) {
    errors.admin_otp_verified = 'OTP verification status is controlled server-side.'
  }

  const clinic = validateCreateClinicInput(raw)
  if (!clinic.ok) Object.assign(errors, clinic.errors)

  const requiredFields = ['email', 'address', 'city', 'state'] as const
  for (const field of requiredFields) {
    const value = raw[field]
    if (typeof value !== 'string' || !value.trim()) {
      errors[field] = `${field} is required.`
    }
  }

  if (Object.keys(errors).length > 0 || !clinic.ok) {
    return { ok: false, message: 'Invalid clinic onboarding data.', errors }
  }

  return {
    ok: true,
    data: {
      clinic_name: clinic.data.clinic_name,
      phone_number: clinic.data.phone_number,
      ...(clinic.data.admin_mobile_number
        ? { admin_mobile_number: clinic.data.admin_mobile_number }
        : {}),
      email: clinic.data.email!,
      address: clinic.data.address!,
      city: clinic.data.city!,
      state: clinic.data.state!,
    },
  }
}

function extractEditableClinicFields(
  raw: Record<string, unknown>,
  errors: Record<string, string>
): UpdateClinicInput {
  if ('owner_id' in raw) {
    errors.owner_id = 'owner_id cannot be changed via this endpoint.'
  }

  // Prevent clinic owners from modifying approval status
  if ('approval_status' in raw) {
    errors.approval_status = 'approval_status cannot be modified via this endpoint.'
  }

  // Prevent clinic owners from modifying is_active (only Super Admin can)
  if ('is_active' in raw) {
    errors.is_active = 'is_active cannot be modified via this endpoint.'
  }

  // Prevent clinic owners from modifying rejection_reason or OTP activation fields
  if ('rejection_reason' in raw) {
    errors.rejection_reason = 'rejection_reason cannot be modified via this endpoint.'
  }

  if ('admin_otp_verified' in raw) {
    errors.admin_otp_verified = 'admin_otp_verified cannot be modified via this endpoint.'
  }

  if ('otp_verified_at' in raw) {
    errors.otp_verified_at = 'otp_verified_at cannot be modified via this endpoint.'
  }

  const update: UpdateClinicInput = {}

  if (raw.clinic_name !== undefined) {
    if (typeof raw.clinic_name !== 'string' || !raw.clinic_name.trim()) {
      errors.clinic_name = 'clinic_name cannot be empty.'
    } else {
      const trimmed = raw.clinic_name.trim()
      if (trimmed.length < 2 || trimmed.length > 120) {
        errors.clinic_name = 'clinic_name must be between 2 and 120 characters.'
      } else {
        update.clinic_name = trimmed
      }
    }
  }

  if (raw.phone_number !== undefined) {
    const phone = validatePhoneText(raw.phone_number, 'phone_number', true, errors)
    if (phone) update.phone_number = phone
  }

  if (raw.admin_mobile_number !== undefined) {
    const adminPhone = validatePhoneText(
      raw.admin_mobile_number,
      'admin_mobile_number',
      true,
      errors
    )
    if (adminPhone) update.admin_mobile_number = adminPhone
  }

  if (raw.email !== undefined) {
    const email = validateEmailText(raw.email, 'email', errors)
    if (email !== undefined) update.email = email
  }

  if (raw.address !== undefined) {
    const address = normalizeOptionalText(raw.address, 'address', 300, errors)
    if (address !== undefined) update.address = address
  }

  if (raw.city !== undefined) {
    const city = normalizeOptionalText(raw.city, 'city', 100, errors)
    if (city !== undefined) update.city = city
  }

  if (raw.state !== undefined) {
    const state = normalizeOptionalText(raw.state, 'state', 100, errors)
    if (state !== undefined) update.state = state
  }

  return update
}

export function validateUpdateClinicInput(
  raw: unknown
): ValidationResult<UpdateClinicInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}
  const update = extractEditableClinicFields(raw, errors)

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid clinic update payload.', errors }
  }

  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      message: 'Provide at least one clinic field to update.',
      errors: { body: 'No updatable fields provided.' },
    }
  }

  return { ok: true, data: update }
}

export function validateResubmitClinicInput(
  raw: unknown
): ValidationResult<UpdateClinicInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}
  const update = extractEditableClinicFields(raw, errors)

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid clinic resubmission payload.', errors }
  }

  return { ok: true, data: update }
}

export function validateCreateDoctorInput(
  raw: unknown
): ValidationResult<CreateDoctorInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}

  let fullName = ''
  if (typeof raw.full_name !== 'string' || !raw.full_name.trim()) {
    errors.full_name = 'full_name is required.'
  } else {
    fullName = raw.full_name.trim()
    if (fullName.length < 2 || fullName.length > 120) {
      errors.full_name = 'full_name must be between 2 and 120 characters.'
    }
  }

  const specialization = normalizeOptionalText(
    raw.specialization,
    'specialization',
    120,
    errors
  )
  const phoneNumber = validatePhoneText(raw.phone_number, 'phone_number', false, errors)
  const email = validateEmailText(raw.email, 'email', errors)

  let profileId: string | null | undefined
  if (raw.profile_id !== undefined) {
    if (raw.profile_id === null || raw.profile_id === '') {
      profileId = null
    } else if (!isValidUuid(raw.profile_id)) {
      errors.profile_id = 'profile_id must be a valid UUID.'
    } else {
      profileId = raw.profile_id.trim()
    }
  }

  let canManageQueue: boolean | undefined
  if (raw.can_manage_queue !== undefined) {
    if (typeof raw.can_manage_queue !== 'boolean') {
      errors.can_manage_queue = 'can_manage_queue must be a boolean.'
    } else {
      canManageQueue = raw.can_manage_queue
    }
  }

  if ('approval_status' in raw) {
    errors.approval_status = 'approval_status cannot be set via this endpoint.'
  }

  if ('rejection_reason' in raw) {
    errors.rejection_reason = 'rejection_reason cannot be set via this endpoint.'
  }

  if ('admin_otp_verified' in raw) {
    errors.admin_otp_verified = 'admin_otp_verified cannot be set via this endpoint.'
  }

  if ('otp_verified_at' in raw) {
    errors.otp_verified_at = 'otp_verified_at cannot be set via this endpoint.'
  }

  const adminMobileNumber = validatePhoneText(
    raw.admin_mobile_number,
    'admin_mobile_number',
    false,
    errors
  )

  let isActive: boolean | undefined
  if (raw.is_active !== undefined) {
    if (typeof raw.is_active !== 'boolean') {
      errors.is_active = 'is_active must be a boolean.'
    } else {
      isActive = raw.is_active
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid doctor data.', errors }
  }

  return {
    ok: true,
    data: {
      full_name: fullName,
      ...(specialization !== undefined ? { specialization } : {}),
      ...(phoneNumber !== undefined ? { phone_number: phoneNumber } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(profileId !== undefined ? { profile_id: profileId } : {}),
      ...(canManageQueue !== undefined ? { can_manage_queue: canManageQueue } : {}),
      ...(isActive !== undefined ? { is_active: isActive } : {}),
    },
  }
}

export function validateUpdateDoctorInput(
  raw: unknown
): ValidationResult<UpdateDoctorInput> {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      message: 'Request body must be a JSON object.',
      errors: { body: 'Expected JSON object.' },
    }
  }

  const errors: Record<string, string> = {}

  if ('clinic_id' in raw) {
    errors.clinic_id = 'clinic_id cannot be changed.'
  }

  const update: UpdateDoctorInput = {}

  if (raw.full_name !== undefined) {
    if (typeof raw.full_name !== 'string' || !raw.full_name.trim()) {
      errors.full_name = 'full_name cannot be empty.'
    } else {
      const trimmed = raw.full_name.trim()
      if (trimmed.length < 2 || trimmed.length > 120) {
        errors.full_name = 'full_name must be between 2 and 120 characters.'
      } else {
        update.full_name = trimmed
      }
    }
  }

  if (raw.specialization !== undefined) {
    const spec = normalizeOptionalText(
      raw.specialization,
      'specialization',
      120,
      errors
    )
    if (spec !== undefined) update.specialization = spec
  }

  if (raw.phone_number !== undefined) {
    const phone = validatePhoneText(raw.phone_number, 'phone_number', false, errors)
    if (phone !== undefined) update.phone_number = phone
  }

  if (raw.email !== undefined) {
    const email = validateEmailText(raw.email, 'email', errors)
    if (email !== undefined) update.email = email
  }

  if (raw.profile_id !== undefined) {
    if (raw.profile_id === null || raw.profile_id === '') {
      update.profile_id = null
    } else if (!isValidUuid(raw.profile_id)) {
      errors.profile_id = 'profile_id must be a valid UUID.'
    } else {
      update.profile_id = raw.profile_id.trim()
    }
  }

  if (raw.can_manage_queue !== undefined) {
    if (typeof raw.can_manage_queue !== 'boolean') {
      errors.can_manage_queue = 'can_manage_queue must be a boolean.'
    } else {
      update.can_manage_queue = raw.can_manage_queue
    }
  }

  if (raw.is_active !== undefined) {
    if (typeof raw.is_active !== 'boolean') {
      errors.is_active = 'is_active must be a boolean.'
    } else {
      update.is_active = raw.is_active
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid doctor update payload.', errors }
  }

  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      message: 'Provide at least one doctor field to update.',
      errors: { body: 'No updatable fields provided.' },
    }
  }

  return { ok: true, data: update }
}
