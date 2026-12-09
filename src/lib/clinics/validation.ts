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

// ---------------------------------------------------------------------------
// Clinic team: doctor sessions, session dates, clinic bookings
// Columns mirror the live schema:
//   doctor_sessions(id, doctor_id, session_name, start_time, end_time,
//                   token_limit, is_active, created_at)
//   session_dates(id, session_id, session_date, token_limit, is_enabled,
//                 created_at)
// ---------------------------------------------------------------------------

export interface CreateDoctorSessionInput {
  doctor_id: string
  session_name: string
  start_time: string
  end_time: string
  token_limit: number
  is_active?: boolean
}

export interface UpdateDoctorSessionInput {
  session_name?: string
  start_time?: string
  end_time?: string
  token_limit?: number
  is_active?: boolean
}

export interface CreateSessionDateInput {
  session_id: string
  session_date: string
  token_limit?: number
  is_enabled?: boolean
}

export interface UpdateSessionDateInput {
  session_date?: string
  token_limit?: number
  is_enabled?: boolean
}

const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

export function isValidTimeText(value: unknown): value is string {
  return typeof value === 'string' && TIME_REGEX.test(value.trim())
}

export function isValidDateText(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_REGEX.test(value.trim())) return false
  const trimmed = value.trim()
  const parsed = new Date(`${trimmed}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().slice(0, 10) === trimmed
}

/** Earliest acceptable session_date (UTC today minus a 1-day timezone tolerance). */
export function earliestSessionDateText(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1))
  return d.toISOString().slice(0, 10)
}

function parseTokenLimit(
  value: unknown,
  field: string,
  errors: Record<string, string>
): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 500) {
    errors[field] = `${field} must be an integer between 1 and 500.`
    return undefined
  }
  return value
}

function parseOptionalBoolean(
  value: unknown,
  field: string,
  errors: Record<string, string>
): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    errors[field] = `${field} must be a boolean.`
    return undefined
  }
  return value
}

export function validateCreateDoctorSessionInput(
  raw: unknown
): ValidationResult<CreateDoctorSessionInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Request body must be a JSON object.', errors: { body: 'Expected JSON object.' } }
  }
  const errors: Record<string, string> = {}

  if ('clinic_id' in raw) {
    errors.clinic_id = 'clinic_id is derived from the doctor assignment.'
  }

  let doctorId = ''
  if (!isValidUuid(raw.doctor_id)) {
    errors.doctor_id = 'doctor_id must be a valid UUID.'
  } else {
    doctorId = raw.doctor_id.trim()
  }

  let sessionName = ''
  if (typeof raw.session_name !== 'string' || !raw.session_name.trim()) {
    errors.session_name = 'session_name is required.'
  } else {
    sessionName = raw.session_name.trim()
    if (sessionName.length < 2 || sessionName.length > 120) {
      errors.session_name = 'session_name must be between 2 and 120 characters.'
    }
  }

  let startTime = ''
  if (!isValidTimeText(raw.start_time)) {
    errors.start_time = 'start_time must be a 24h time (HH:MM).'
  } else {
    startTime = raw.start_time.trim()
  }

  let endTime = ''
  if (!isValidTimeText(raw.end_time)) {
    errors.end_time = 'end_time must be a 24h time (HH:MM).'
  } else {
    endTime = raw.end_time.trim()
  }

  if (
    !errors.start_time &&
    !errors.end_time &&
    endTime.slice(0, 5) <= startTime.slice(0, 5)
  ) {
    errors.end_time = 'end_time must be after start_time.'
  }

  const tokenLimit = parseTokenLimit(raw.token_limit, 'token_limit', errors)
  const isActive = parseOptionalBoolean(raw.is_active, 'is_active', errors)

  if (Object.keys(errors).length > 0 || tokenLimit === undefined) {
    return { ok: false, message: 'Invalid doctor session data.', errors }
  }

  return {
    ok: true,
    data: {
      doctor_id: doctorId,
      session_name: sessionName,
      start_time: startTime,
      end_time: endTime,
      token_limit: tokenLimit,
      ...(isActive !== undefined ? { is_active: isActive } : {}),
    },
  }
}

export function validateUpdateDoctorSessionInput(
  raw: unknown
): ValidationResult<UpdateDoctorSessionInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Request body must be a JSON object.', errors: { body: 'Expected JSON object.' } }
  }
  const errors: Record<string, string> = {}

  if ('doctor_id' in raw) {
    errors.doctor_id = 'doctor_id cannot be changed; delete and recreate the session.'
  }
  if ('clinic_id' in raw) {
    errors.clinic_id = 'clinic_id cannot be changed.'
  }

  const update: UpdateDoctorSessionInput = {}

  if (raw.session_name !== undefined) {
    if (typeof raw.session_name !== 'string' || !raw.session_name.trim()) {
      errors.session_name = 'session_name cannot be empty.'
    } else if (raw.session_name.trim().length < 2 || raw.session_name.trim().length > 120) {
      errors.session_name = 'session_name must be between 2 and 120 characters.'
    } else {
      update.session_name = raw.session_name.trim()
    }
  }

  if (raw.start_time !== undefined) {
    if (!isValidTimeText(raw.start_time)) {
      errors.start_time = 'start_time must be a 24h time (HH:MM).'
    } else {
      update.start_time = raw.start_time.trim()
    }
  }

  if (raw.end_time !== undefined) {
    if (!isValidTimeText(raw.end_time)) {
      errors.end_time = 'end_time must be a 24h time (HH:MM).'
    } else {
      update.end_time = raw.end_time.trim()
    }
  }

  if (
    update.start_time !== undefined &&
    update.end_time !== undefined &&
    update.end_time.slice(0, 5) <= update.start_time.slice(0, 5)
  ) {
    errors.end_time = 'end_time must be after start_time.'
  }

  if (raw.token_limit !== undefined) {
    const tokenLimit = parseTokenLimit(raw.token_limit, 'token_limit', errors)
    if (tokenLimit !== undefined) update.token_limit = tokenLimit
  }

  const isActive = parseOptionalBoolean(raw.is_active, 'is_active', errors)
  if (isActive !== undefined) update.is_active = isActive

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid doctor session update.', errors }
  }
  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      message: 'Provide at least one session field to update.',
      errors: { body: 'No updatable fields provided.' },
    }
  }

  return { ok: true, data: update }
}

export function validateCreateSessionDateInput(
  raw: unknown
): ValidationResult<CreateSessionDateInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Request body must be a JSON object.', errors: { body: 'Expected JSON object.' } }
  }
  const errors: Record<string, string> = {}

  let sessionId = ''
  if (!isValidUuid(raw.session_id)) {
    errors.session_id = 'session_id must be a valid UUID.'
  } else {
    sessionId = raw.session_id.trim()
  }

  let sessionDate = ''
  if (!isValidDateText(raw.session_date)) {
    errors.session_date = 'session_date must be a valid date (YYYY-MM-DD).'
  } else {
    sessionDate = raw.session_date.trim()
    if (sessionDate < earliestSessionDateText()) {
      errors.session_date = 'session_date cannot be in the past.'
    }
  }

  let tokenLimit: number | undefined
  if (raw.token_limit !== undefined) {
    tokenLimit = parseTokenLimit(raw.token_limit, 'token_limit', errors)
  }

  const isEnabled = parseOptionalBoolean(raw.is_enabled, 'is_enabled', errors)

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid session date data.', errors }
  }

  return {
    ok: true,
    data: {
      session_id: sessionId,
      session_date: sessionDate,
      ...(tokenLimit !== undefined ? { token_limit: tokenLimit } : {}),
      ...(isEnabled !== undefined ? { is_enabled: isEnabled } : {}),
    },
  }
}

export function validateUpdateSessionDateInput(
  raw: unknown
): ValidationResult<UpdateSessionDateInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Request body must be a JSON object.', errors: { body: 'Expected JSON object.' } }
  }
  const errors: Record<string, string> = {}

  if ('session_id' in raw) {
    errors.session_id = 'session_id cannot be changed.'
  }

  const update: UpdateSessionDateInput = {}

  if (raw.session_date !== undefined) {
    if (!isValidDateText(raw.session_date)) {
      errors.session_date = 'session_date must be a valid date (YYYY-MM-DD).'
    } else if (raw.session_date.trim() < earliestSessionDateText()) {
      errors.session_date = 'session_date cannot be in the past.'
    } else {
      update.session_date = raw.session_date.trim()
    }
  }

  if (raw.token_limit !== undefined) {
    const tokenLimit = parseTokenLimit(raw.token_limit, 'token_limit', errors)
    if (tokenLimit !== undefined) update.token_limit = tokenLimit
  }

  const isEnabled = parseOptionalBoolean(raw.is_enabled, 'is_enabled', errors)
  if (isEnabled !== undefined) update.is_enabled = isEnabled

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid session date update.', errors }
  }
  if (Object.keys(update).length === 0) {
    return {
      ok: false,
      message: 'Provide at least one session date field to update.',
      errors: { body: 'No updatable fields provided.' },
    }
  }

  return { ok: true, data: update }
}

export const BOOKING_STATUSES = [
  'booked',
  'waiting',
  'consulting',
  'completed',
  'cancelled',
  'skipped',
] as const

export type ClinicBookingStatus = (typeof BOOKING_STATUSES)[number]

export function isValidClinicBookingStatus(value: unknown): value is ClinicBookingStatus {
  return (
    typeof value === 'string' &&
    (BOOKING_STATUSES as readonly string[]).includes(value)
  )
}
