export type ApprovalStatus = 'pending' | 'approved' | 'rejected'

export interface ClinicRow {
  id: string
  clinic_name: string
  owner_id: string
  phone_number: string
  admin_mobile_number?: string | null
  email: string | null
  address: string | null
  city: string | null
  state: string | null
  is_active: boolean | null
  approval_status: ApprovalStatus
  rejection_reason: string | null
  admin_otp_verified?: boolean
  otp_verified_at?: string | null
  created_at: string | null
}

export interface DoctorRow {
  id: string
  clinic_id: string
  full_name: string
  specialization: string | null
  phone_number: string | null
  email: string | null
  profile_id: string | null
  can_manage_queue: boolean
  is_active: boolean | null
  created_at: string | null
}

export interface CreateClinicInput {
  clinic_name: string
  phone_number: string
  admin_mobile_number?: string | null
  email?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  is_active?: boolean
  owner_id?: string
}

export interface UpdateClinicInput {
  clinic_name?: string
  phone_number?: string
  admin_mobile_number?: string | null
  email?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  is_active?: boolean
}

export interface CreateDoctorInput {
  full_name: string
  specialization?: string | null
  phone_number?: string | null
  email?: string | null
  profile_id?: string | null
  can_manage_queue?: boolean
  is_active?: boolean
}

export interface UpdateDoctorInput {
  full_name?: string
  specialization?: string | null
  phone_number?: string | null
  email?: string | null
  profile_id?: string | null
  can_manage_queue?: boolean
  is_active?: boolean
}
