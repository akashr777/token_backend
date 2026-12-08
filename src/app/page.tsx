import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { isValidAppRole, ROLE_LABELS } from '@/lib/auth/roles'
import { headers } from 'next/headers'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'

export default async function HomePage() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  let roleLabel: string | null = null
  let fullName: string | null = null

  if (user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name, role')
      .eq('id', user.id)
      .maybeSingle()

    fullName = profile?.full_name ?? null
    roleLabel = isValidAppRole(profile?.role) ? ROLE_LABELS[profile.role] : 'User'
  }

  const headersList = await headers()
  const cookieHeader = headersList.get('cookie')

  return (
    <div className="card">
      <h1 className="title">Token Booking App</h1>
      <p className="subtitle">
        Mobile OTP authentication and role-based session management powered by Supabase Auth.
      </p>

      {user ? (
        <div>
          <div className="alert alert-success">
            Signed in as <strong>{fullName || user.phone || user.id}</strong>{' '}
            {roleLabel ? `(${roleLabel})` : ''}
          </div>
          <div className="actions-row">
            <Link href="/dashboard" className="btn btn-primary btn-sm-auto">
              Open Dashboard
            </Link>
            <form action="/auth/signout" method="post">
              <button type="submit" className="btn btn-secondary">
                Logout
              </button>
            </form>
          </div>
        </div>
      ) : (
        <div className="actions-row">
          <Link href="/login" className="btn btn-primary btn-sm-auto">
            Sign In with Mobile OTP
          </Link>
          <Link href="/register" className="btn btn-secondary">
            Register New Account
          </Link>
        </div>
      )}
    </div>
  )
}
