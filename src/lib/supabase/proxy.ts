import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'

const PROTECTED_PREFIXES = ['/dashboard', '/super-admin']
const AUTH_ONLY_PATHS = ['/login', '/register']

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value)
            response.cookies.set(name, value, options)
          })
        },
      },
    }
  )

  const {
    data: { user },
  } = await supabase.auth.getUser()
  const isAuthenticated = Boolean(user)
  const pathname = request.nextUrl.pathname

  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  )
  const isAuthPage = AUTH_ONLY_PATHS.some((path) => pathname === path)

  if (!isAuthenticated && isProtected) {
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = '/login'
    loginUrl.searchParams.set('next', pathname)
    response = NextResponse.redirect(loginUrl)
  }

  if (isAuthenticated && isAuthPage && user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single()

    const destinationUrl = request.nextUrl.clone()
    destinationUrl.pathname = profile?.role === 'super_admin' ? '/super-admin' : '/dashboard'
    destinationUrl.searchParams.delete('next')
    response = NextResponse.redirect(destinationUrl)
  }

  response.headers.set('Cache-Control', 'private, no-store, max-age=0')
  return response
}
