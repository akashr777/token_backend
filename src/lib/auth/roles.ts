export const APP_ROLES = [
  'user',
  'clinic_owner',
  'doctor',
  'super_admin',
] as const

export type AppRole = (typeof APP_ROLES)[number]

export interface ProfileRow {
  id: string
  full_name: string
  mobile_number: string | null
  role: AppRole
  created_at: string | null
}

export const ROLE_LABELS: Record<AppRole, string> = {
  user: 'Patient (User)',
  clinic_owner: 'Clinic Owner',
  doctor: 'Doctor',
  super_admin: 'Super Admin',
}

export const ROLE_DESCRIPTIONS: Record<AppRole, string> = {
  user: 'Manage family patient profiles and book tokens online after mobile OTP verification.',
  clinic_owner: 'Manage clinics, doctors, schedules, and live queues.',
  doctor: 'Manage sessions and live consultation queues across assigned clinics.',
  super_admin: 'Manage all clinics and platform-wide administration.',
}

export function isValidAppRole(value: unknown): value is AppRole {
  return typeof value === 'string' && (APP_ROLES as readonly string[]).includes(value)
}
