import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { isValidAppRole, ROLE_LABELS, type AppRole } from '@/lib/auth/roles'
import ClinicApprovalsList from './clinic-approvals-list'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

async function getPendingClinics() {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('clinics')
    .select(`
      *,
      owner:profiles!clinics_owner_id_fkey(id, full_name, phone_number)
    `)
    .eq('approval_status', 'pending')
    .order('created_at', { ascending: false })

  if (error) {
    console.error('Failed to fetch pending clinics:', error)
    return []
  }

  return data ?? []
}

export default async function ClinicApprovalsPage() {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login')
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

  const pendingClinics = await getPendingClinics()

  return (
    <div className="card">
      <div className="header">
        <div>
          <h1 className="title">Clinic Approvals</h1>
          <p className="subtitle" style={{ marginBottom: 0 }}>
            Review and manage pending clinic registration applications
          </p>
        </div>
        <form action="/auth/signout" method="post">
          <button type="submit" className="btn btn-danger">
            Logout
          </button>
        </form>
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
