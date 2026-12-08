import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import {
  isValidAppRole,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  type AppRole,
} from '@/lib/auth/roles'
import ProfileForm from './profile-form'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

async function getClinicApprovalStatus(supabase: any, userId: string) {
  const { data, error } = await supabase
    .from('clinics')
    .select('approval_status, rejection_reason, is_active')
    .eq('owner_id', userId)
    .maybeSingle()

  if (error || !data) {
    return null
  }

  return data
}

export default async function DashboardPage() {
  const supabase = await createClient()

  // Session is validated by middleware; get user data
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    // Fallback: middleware should handle this, but redirect if it fails
    redirect('/login')
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('id, full_name, mobile_number, role, created_at')
    .eq('id', user.id)
    .single()

  const role: AppRole = isValidAppRole(profile?.role) ? profile.role : 'user'
  const isPhoneVerified = Boolean(user.phone && user.phone_confirmed_at)

  // Get clinic approval status for clinic owners
  let clinicApproval = null
  if (role === 'clinic_owner') {
    clinicApproval = await getClinicApprovalStatus(supabase, user.id)
  }

  return (
    <div className="card">
      <div className="header">
        <div>
          <h1 className="title">Authenticated Session</h1>
          <p className="subtitle" style={{ marginBottom: 0 }}>
            {ROLE_DESCRIPTIONS[role]}
          </p>
        </div>
        <form action="/auth/signout" method="post">
          <button type="submit" className="btn btn-danger">
            Logout
          </button>
        </form>
      </div>

      {profileError && (
        <div className="alert alert-error" role="alert">
          Could not load profile record: {profileError.message}
        </div>
      )}

      {/* Super Admin: Link to Super Admin Console */}
      {role === 'super_admin' && (
        <div className="alert alert-success" style={{ marginBottom: 20 }}>
          <Link href="/super-admin" style={{ fontWeight: 600 }}>
            Open Super Admin Console →
          </Link>
        </div>
      )}

      {/* Clinic Owner: Show approval status */}
      {role === 'clinic_owner' && clinicApproval && (
        <div
          className={`alert ${
            clinicApproval.approval_status === 'approved'
              ? 'alert-success'
              : clinicApproval.approval_status === 'rejected'
                ? 'alert-error'
                : 'alert-error'
          }`}
          style={{ marginBottom: 20 }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Clinic Status: {clinicApproval.approval_status.toUpperCase()}
          </div>
          {clinicApproval.approval_status === 'pending' && (
            <div style={{ fontSize: '0.9rem' }}>
              Your clinic application is under review. You will be notified once it is approved.
            </div>
          )}
          {clinicApproval.approval_status === 'rejected' && clinicApproval.rejection_reason && (
            <div style={{ fontSize: '0.9rem', marginTop: 4 }}>
              Reason: {clinicApproval.rejection_reason}
            </div>
          )}
          {clinicApproval.approval_status === 'approved' && !clinicApproval.is_active && (
            <div style={{ fontSize: '0.9rem' }}>
              Your clinic has been approved and is now active.
            </div>
          )}
        </div>
      )}

      <div className="meta-grid">
        <div className="meta-box">
          <div className="meta-label">Role (Read-Only)</div>
          <div className="meta-value">
            <span className="badge">{ROLE_LABELS[role]}</span>
          </div>
        </div>

        <div className="meta-box">
          <div className="meta-label">Mobile Number</div>
          <div className="meta-value">
            {profile?.mobile_number || user.phone || 'Not linked'}
          </div>
        </div>

        <div className="meta-box">
          <div className="meta-label">OTP Verification</div>
          <div className="meta-value">
            {isPhoneVerified ? 'Verified' : 'Unverified'}
          </div>
        </div>

        <div className="meta-box">
          <div className="meta-label">User ID</div>
          <div className="meta-value" style={{ fontSize: '0.82rem' }}>
            {user.id}
          </div>
        </div>
      </div>

      <p style={{ fontSize: '0.85rem', color: 'var(--muted)', marginBottom: 20 }}>
        Role assignments (`user`, `clinic_owner`, `doctor`, `super_admin`) are
        enforced in PostgreSQL and cannot be modified by end users.
      </p>

      <ProfileForm
        userId={user.id}
        initialFullName={profile?.full_name ?? ''}
      />
    </div>
  )
}
