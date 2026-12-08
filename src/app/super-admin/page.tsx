import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { isValidAppRole, type AppRole } from '@/lib/auth/roles'
import ClinicApprovalsList from '@/app/dashboard/admin/clinic-approvals/clinic-approvals-list'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

async function getPendingApplications() {
  const supabase = await createClient()
  const [{ data: apps }, { data: clinics }] = await Promise.all([
    supabase
      .from('clinic_applications')
      .select(
        'id, clinic_name, phone_number, clinic_email, admin_email, address, city, state, submitted_at, admin_full_name, admin_mobile_number, claimed_clinic_id'
      )
      .eq('status', 'pending')
      .order('submitted_at', { ascending: false }),
    supabase
      .from('clinics')
      .select(`
        id, clinic_name, phone_number, email, address, city, state, created_at,
        owner:profiles!clinics_owner_id_fkey(id, full_name, mobile_number)
      `)
      .eq('approval_status', 'pending')
      .order('created_at', { ascending: false }),
  ])

  const normalizedApps = (apps ?? []).map((app) => ({
    id: app.id,
    clinic_name: app.clinic_name,
    phone_number: app.phone_number,
    email: app.clinic_email ?? app.admin_email ?? null,
    address: app.address ?? null,
    city: app.city ?? null,
    state: app.state ?? null,
    created_at: app.submitted_at ?? null,
    owner: {
      id: app.id,
      full_name: app.admin_full_name ?? null,
      phone_number: app.admin_mobile_number ?? null,
    },
  }))

  const normalizedClinics = (clinics ?? []).map((clinic) => {
    const ownerObj = Array.isArray(clinic.owner) ? clinic.owner[0] : clinic.owner
    return {
      id: clinic.id,
      clinic_name: clinic.clinic_name,
      phone_number: clinic.phone_number,
      email: clinic.email ?? null,
      address: clinic.address ?? null,
      city: clinic.city ?? null,
      state: clinic.state ?? null,
      created_at: clinic.created_at ?? null,
      owner: ownerObj
        ? {
            id: ownerObj.id,
            full_name: ownerObj.full_name ?? null,
            phone_number: ownerObj.mobile_number ?? null,
          }
        : null,
    }
  })

  return [...normalizedApps, ...normalizedClinics]
}

export default async function SuperAdminPage() {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login?next=/super-admin')
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, role')
    .eq('id', user.id)
    .single()

  const role: AppRole = isValidAppRole(profile?.role) ? profile.role : 'user'

  if (role !== 'super_admin') {
    redirect('/dashboard')
  }

  const pendingClinics = await getPendingApplications()

  return (
    <div className="card">
      <div className="header">
        <div>
          <h1 className="title">Super Admin Console</h1>
          <p className="subtitle" style={{ marginBottom: 0 }}>
            Pending clinic onboarding applications awaiting review
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Link href="/dashboard" className="btn btn-secondary">
            Session Details
          </Link>
          <form action="/auth/signout" method="post">
            <button type="submit" className="btn btn-danger">
              Logout
            </button>
          </form>
        </div>
      </div>

      <div className="meta-box" style={{ marginBottom: 20 }}>
        <div className="meta-label">Pending Applications</div>
        <div className="meta-value">
          <span className="badge">{pendingClinics.length}</span>
        </div>
      </div>

      <ClinicApprovalsList clinics={pendingClinics} />
    </div>
  )
}
