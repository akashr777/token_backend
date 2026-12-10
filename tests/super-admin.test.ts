import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { provisionInitialSuperAdmin } from '../scripts/provision-super-admin.mjs'
import { serializeClinicApplicationForAdmin } from '../src/lib/clinics/applications.ts'

function createFakeServiceRoleToken(role = 'service_role') {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ role, iss: 'supabase' })).toString('base64url')
  return `${header}.${payload}.signature`
}

function createFakeAdminClient(initialState: {
  users: Array<{
    id: string
    phone: string
    phone_confirmed_at: string | null
    app_metadata?: Record<string, unknown>
  }>
  profiles: Array<{
    id: string
    full_name: string
    mobile_number: string | null
    role: string
  }>
}) {
  const state = {
    users: initialState.users.map((u) => ({ ...u, app_metadata: { ...(u.app_metadata ?? {}) } })),
    profiles: initialState.profiles.map((p) => ({ ...p })),
  }

  return {
    state,
    auth: {
      admin: {
        async listUsers() {
          return { data: { users: state.users }, error: null }
        },
        async updateUserById(userId: string, attrs: { app_metadata?: Record<string, unknown> }) {
          const target = state.users.find((u) => u.id === userId)
          if (!target) {
            return { data: null, error: { message: 'User not found' } }
          }
          target.app_metadata = { ...(target.app_metadata ?? {}), ...(attrs.app_metadata ?? {}) }
          return { data: { user: target }, error: null }
        },
      },
    },
    from(table: string) {
      assert.equal(table, 'profiles')
      const filters: Array<[string, unknown]> = []
      let pendingUpdate: Record<string, unknown> | null = null

      const chain = {
        select() {
          return chain
        },
        update(patch: Record<string, unknown>) {
          pendingUpdate = patch
          return chain
        },
        eq(col: string, val: unknown) {
          filters.push([col, val])
          return chain
        },
        then(resolve: (value: unknown) => unknown) {
          const matched = state.profiles.filter((row) =>
            filters.every(([k, v]) => (row as Record<string, unknown>)[k] === v)
          )
          return Promise.resolve({ data: matched, error: null }).then(resolve)
        },
        async single() {
          const matched = state.profiles.filter((row) =>
            filters.every(([k, v]) => (row as Record<string, unknown>)[k] === v)
          )
          if (pendingUpdate) {
            if (matched.length === 0) {
              return { data: null, error: { message: 'Profile not found or role mismatch' } }
            }
            Object.assign(matched[0], pendingUpdate)
            return { data: { ...matched[0] }, error: null }
          }
          if (matched.length === 0) {
            return { data: null, error: { message: 'Profile not found' } }
          }
          return { data: { ...matched[0] }, error: null }
        },
      }
      return chain
    },
  }
}

test('provisionInitialSuperAdmin verifies Auth user & profile, rejects unsafe inputs, and prevents reuse', async () => {
  const serviceKey = createFakeServiceRoleToken('service_role')
  const anonKey = createFakeServiceRoleToken('anon')

  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sb_publishable_not_allowed',
        targetPhone: '+919876543210',
        confirmed: true,
      }),
    /publishable key/i
  )

  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: anonKey,
        targetPhone: '+919876543210',
        confirmed: true,
      }),
    /Expected service_role credential/i
  )

  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'sbp_invalid_account_token',
        targetPhone: '+919876543210',
        confirmed: true,
      }),
    /account access token/i
  )

  const unconfirmedClient = createFakeAdminClient({
    users: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        phone: '919876543210',
        phone_confirmed_at: null,
      },
    ],
    profiles: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        full_name: 'Unverified Patient',
        mobile_number: '919876543210',
        role: 'user',
      },
    ],
  })

  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: serviceKey,
        targetPhone: '+919876543210',
        confirmed: true,
        adminClient: unconfirmedClient,
      }),
    /OTP verification/i
  )

  const staffClient = createFakeAdminClient({
    users: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        phone: '919876543211',
        phone_confirmed_at: '2026-12-08T00:00:00Z',
      },
    ],
    profiles: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        full_name: 'Owner Account',
        mobile_number: '919876543211',
        role: 'clinic_owner',
      },
    ],
  })

  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: serviceKey,
        targetPhone: '+919876543211',
        confirmed: true,
        adminClient: staffClient,
      }),
    /role="user"/i
  )

  // Valid verified patient account promotion + idempotency + lock against second user
  const patientAndOtherClient = createFakeAdminClient({
    users: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        phone: '919000000001',
        phone_confirmed_at: '2026-12-08T00:00:00Z',
      },
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        phone: '919000000002',
        phone_confirmed_at: '2026-12-08T00:00:00Z',
      },
    ],
    profiles: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        full_name: 'Initial Patient Admin',
        mobile_number: '919000000001',
        role: 'user',
      },
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        full_name: 'Other Patient',
        mobile_number: '919000000002',
        role: 'user',
      },
    ],
  })

  const dryRunResult = await provisionInitialSuperAdmin({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: serviceKey,
    targetPhone: '+919000000001',
    dryRun: true,
    adminClient: patientAndOtherClient,
  })
  assert.equal(dryRunResult.status, 'dry_run_ready')
  assert.equal(patientAndOtherClient.state.profiles[0].role, 'user')

  const promotedResult = await provisionInitialSuperAdmin({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: serviceKey,
    targetPhone: '+919000000001',
    confirmed: true,
    adminClient: patientAndOtherClient,
  })
  assert.equal(promotedResult.status, 'promoted')
  assert.equal(patientAndOtherClient.state.profiles[0].role, 'super_admin')
  assert.equal(patientAndOtherClient.state.users[0].app_metadata.role, 'super_admin')

  // Idempotent re-run on the same account succeeds without modifying other rows
  const idempotentResult = await provisionInitialSuperAdmin({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: serviceKey,
    targetPhone: '+919000000001',
    confirmed: true,
    adminClient: patientAndOtherClient,
  })
  assert.equal(idempotentResult.status, 'already_provisioned')

  // Attempting to reuse script on a second user is blocked
  await assert.rejects(
    () =>
      provisionInitialSuperAdmin({
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: serviceKey,
        targetPhone: '+919000000002',
        confirmed: true,
        adminClient: patientAndOtherClient,
      }),
    /already exists/i
  )
})

test('serializeClinicApplicationForAdmin returns full application details without leaking status_token_hash', () => {
  const serialized = serializeClinicApplicationForAdmin({
    id: 'app-1',
    clinic_name: 'CarePlus Polyclinic',
    clinic_type: 'Specialty Polyclinic',
    registration_number: 'KL-REG-2026',
    phone_number: '+914842223344',
    clinic_email: 'desk@careplus.in',
    address: '100 Marine Drive',
    city: 'Kochi',
    state: 'Kerala',
    postal_code: '682011',
    opening_time: '08:30',
    closing_time: '20:00',
    avg_consultation_minutes: 15,
    walkin_enabled: true,
    admin_full_name: 'Dr. Anand Nair',
    admin_mobile_number: '+919845001122',
    admin_email: 'anand@careplus.in',
    status: 'pending',
    rejection_reason: null,
    claimed_clinic_id: null,
    submitted_at: '2026-12-08T05:00:00Z',
    status_token_hash: 'secret_hash_should_not_appear',
  })

  assert.equal(serialized.clinic_type, 'Specialty Polyclinic')
  assert.equal(serialized.registration_number, 'KL-REG-2026')
  assert.equal(serialized.postal_code, '682011')
  assert.equal(serialized.opening_time, '08:30')
  assert.equal(serialized.closing_time, '20:00')
  assert.equal(serialized.avg_consultation_minutes, 15)
  assert.equal(serialized.walkin_enabled, true)
  assert.equal(serialized.admin_full_name, 'Dr. Anand Nair')
  assert.equal(serialized.admin_email, 'anand@careplus.in')
  assert.equal('status_token_hash' in serialized, false)
})

test('Super Admin backend routes, pages, and proxy enforce super_admin authorization and keep secrets out of app src', () => {
  const adminListRoute = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'admin', 'clinic-approvals', 'route.ts'),
    'utf8'
  )
  assert.match(adminListRoute, /actor\.data\.role !== 'super_admin'/)
  assert.match(adminListRoute, /jsonError\(403/)

  const adminPatchRoute = fs.readFileSync(
    path.join(
      process.cwd(),
      'src',
      'app',
      'api',
      'admin',
      'clinic-approvals',
      '[clinicId]',
      'route.ts'
    ),
    'utf8'
  )
  assert.match(adminPatchRoute, /actor\.data\.role !== 'super_admin'/)
  assert.match(adminPatchRoute, /approve_clinic_application_request/)
  assert.match(adminPatchRoute, /reject_clinic_application_request/)

  const superAdminPage = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'super-admin', 'page.tsx'),
    'utf8'
  )
  assert.match(superAdminPage, /if \(role !== 'super_admin'\)/)
  assert.match(superAdminPage, /redirect\('\/dashboard'\)/)

  const backendProxy = fs.readFileSync(
    path.join(process.cwd(), 'src', 'lib', 'supabase', 'proxy.ts'),
    'utf8'
  )
  assert.match(backendProxy, /PROTECTED_PREFIXES = \['\/dashboard', '\/super-admin'\]/)
  assert.match(backendProxy, /profile\?\.role === 'super_admin' \? '\/super-admin' : '\/dashboard'/)

  const scriptSource = fs.readFileSync(
    path.join(process.cwd(), 'scripts', 'provision-super-admin.mjs'),
    'utf8'
  )
  // Must never hardcode a phone number in source
  assert.equal(/\+?91\d{10}/.test(scriptSource), false)

  // Frontend src must never reference SUPABASE_SERVICE_ROLE_KEY, and only the
  // explicit server-only admin client factory may read it in backend src.
  const allowedServiceRoleFile = path.resolve(
    process.cwd(),
    'src',
    'lib',
    'supabase',
    'admin.ts'
  )

  for (const dir of [
    path.join(process.cwd(), 'src'),
    path.join(process.cwd(), 'tokendesk-frontend', 'src'),
  ]) {
    const stack = [dir]
    while (stack.length > 0) {
      const current = stack.pop()!
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8')
          const resolvedFull = path.resolve(full)
          if (resolvedFull === allowedServiceRoleFile) {
            assert.match(content, /typeof window !== 'undefined'/)
            continue
          }
          assert.equal(
            content.includes('SUPABASE_SERVICE_ROLE_KEY'),
            false,
            `${full} must not reference SUPABASE_SERVICE_ROLE_KEY`
          )
          if (/['"]use client['"]/.test(content)) {
            assert.equal(
              content.includes('@/lib/supabase/admin'),
              false,
              `Client file ${full} must never import server admin helper`
            )
          }
        }
      }
    }
  }
})
