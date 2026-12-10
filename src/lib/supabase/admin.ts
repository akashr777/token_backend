import { createClient, type SupabaseClient } from '@supabase/supabase-js'

function validateServiceRoleCredential(rawKey: string): string {
  const key = rawKey.trim().replace(/^['"]|['"]$/g, '')
  if (!key) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required.')
  }
  if (key.includes('<') || key.includes('>') || key.includes('your-supabase-')) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY contains a placeholder value.')
  }
  if (key.startsWith('sb_publishable_') || key.startsWith('sbp_')) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY must be a project Secret or service_role JWT.')
  }

  const parts = key.split('.')
  if (parts.length === 3) {
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload = JSON.parse(payloadJson) as { role?: string }
    if (payload?.role && payload.role !== 'service_role') {
      throw new Error(`Invalid JWT role "${String(payload.role)}". Expected service_role.`)
    }
  }

  return key
}

/**
 * Creates a server-only Supabase admin client using SUPABASE_SERVICE_ROLE_KEY.
 * Intended strictly for staging/test utilities gated behind explicit server env flags.
 */
export function createServiceRoleClient(): SupabaseClient {
  if (typeof window !== 'undefined') {
    throw new Error('createServiceRoleClient() can only execute on the server.')
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()
  const rawKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!url) {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL is required.')
  }
  if (!rawKey?.trim()) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required.')
  }

  const key = validateServiceRoleCredential(rawKey)

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  })
}
