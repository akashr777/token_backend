import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  validateClinicOwnerOnboardingInput,
  type ClinicOwnerOnboardingInput,
} from '../src/lib/clinics/validation.ts'
import {
  createClinic,
  onboardClinicOwner,
  type AuthenticatedActor,
} from '../src/lib/clinics/service.ts'

const PATIENT_ID = '77777777-7777-4777-8777-777777777777'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'

const validInput = {
  clinic_name: '  Northside Clinic  ',
  phone_number: '+91 9876543210',
  email: 'INFO@NORTHSIDE.IN',
  address: '  10 Clinic Road  ',
  city: 'Kochi',
  state: 'Kerala',
}

test('clinic owner onboarding validates and normalizes all required clinic fields', () => {
  const result = validateClinicOwnerOnboardingInput(validInput)
  assert.equal(result.ok, true)
  if (!result.ok) return

  assert.deepEqual(result.data, {
    clinic_name: 'Northside Clinic',
    phone_number: '+91 9876543210',
    email: 'info@northside.in',
    address: '10 Clinic Road',
    city: 'Kochi',
    state: 'Kerala',
  })
})

test('clinic owner onboarding rejects missing fields and client-supplied ownership/status', () => {
  for (const field of ['email', 'address', 'city', 'state'] as const) {
    const result = validateClinicOwnerOnboardingInput({
      ...validInput,
      [field]: '  ',
    })
    assert.equal(result.ok, false, `${field} must be required`)
    if (!result.ok) assert.ok(result.errors[field])
  }

  const spoofedOwner = validateClinicOwnerOnboardingInput({
    ...validInput,
    owner_id: OWNER_ID,
  })
  assert.equal(spoofedOwner.ok, false)
  if (!spoofedOwner.ok) assert.ok(spoofedOwner.errors.owner_id)

  const spoofedStatus = validateClinicOwnerOnboardingInput({
    ...validInput,
    is_active: false,
  })
  assert.equal(spoofedStatus.ok, false)
  if (!spoofedStatus.ok) assert.ok(spoofedStatus.errors.is_active)
})

test('only a patient actor can call the onboarding RPC and owner ID is never client supplied', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const fake = {
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args })
      return {
        data: {
          id: '11111111-1111-4111-8111-111111111111',
          clinic_name: 'Northside Clinic',
          owner_id: PATIENT_ID,
          phone_number: '+91 9876543210',
          email: 'info@northside.in',
          address: '10 Clinic Road',
          city: 'Kochi',
          state: 'Kerala',
          is_active: true,
          created_at: '2026-12-07T10:00:00Z',
        },
        error: null,
      }
    },
  } as unknown as SupabaseClient
  const input = validateClinicOwnerOnboardingInput(validInput)
  assert.equal(input.ok, true)
  if (!input.ok) return

  const patient: AuthenticatedActor = { userId: PATIENT_ID, role: 'user' }
  const result = await onboardClinicOwner(fake, patient, input.data)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'register_clinic_owner')
  assert.deepEqual(calls[0].args, {
    p_clinic_name: 'Northside Clinic',
    p_phone_number: '+91 9876543210',
    p_email: 'info@northside.in',
    p_address: '10 Clinic Road',
    p_city: 'Kochi',
    p_state: 'Kerala',
  })
  if (result.ok) assert.equal(result.data.owner_id, PATIENT_ID)

  const owner: AuthenticatedActor = { userId: OWNER_ID, role: 'clinic_owner' }
  const denied = await onboardClinicOwner(fake, owner, input.data)
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.equal(denied.status, 403)
  assert.equal(calls.length, 1)
})

test('onboarding maps duplicate and authorization RPC errors without falling back to direct inserts', async () => {
  const input: ClinicOwnerOnboardingInput = {
    clinic_name: 'Northside Clinic',
    phone_number: '+91 9876543210',
    email: 'info@northside.in',
    address: '10 Clinic Road',
    city: 'Kochi',
    state: 'Kerala',
  }
  for (const [code, expectedStatus] of [
    ['23505', 409],
    ['42501', 403],
  ] as const) {
    const fake = {
      async rpc() {
        return { data: null, error: { code, message: 'Rejected by database.' } }
      },
      from() {
        throw new Error('Onboarding must not insert a clinic outside the RPC.')
      },
    } as unknown as SupabaseClient
    const result = await onboardClinicOwner(
      fake,
      { userId: PATIENT_ID, role: 'user' },
      input
    )
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.status, expectedStatus)
  }
})

test('patient role cannot use direct clinic creation; the dedicated onboarding route uses the guarded service', async () => {
  const fake = {
    from() {
      throw new Error('Patient roles must never issue direct clinic inserts.')
    },
  } as unknown as SupabaseClient

  const directCreate = await createClinic(
    fake,
    { userId: PATIENT_ID, role: 'user' },
    {
      clinic_name: 'Northside Clinic',
      phone_number: '+91 9876543210',
    }
  )
  assert.equal(directCreate.ok, false)
  if (!directCreate.ok) assert.equal(directCreate.status, 403)

  const clinicsRoute = fs.readFileSync(
    path.resolve(process.cwd(), 'src/app/api/clinics/route.ts'),
    'utf8'
  )
  const onboardingRoute = fs.readFileSync(
    path.resolve(process.cwd(), 'src/app/api/clinics/onboard/route.ts'),
    'utf8'
  )
  assert.match(clinicsRoute, /actor\.data\.role !== 'clinic_owner'/)
  assert.match(clinicsRoute, /actor\.data\.role !== 'super_admin'/)
  assert.match(onboardingRoute, /actor\.data\.role !== 'user'/)
  assert.match(onboardingRoute, /validateClinicOwnerOnboardingInput/)
  assert.match(onboardingRoute, /onboardClinicOwner\(/)
})

test('database onboarding RPC is limited to authenticated users and binds clinic ownership to auth.uid', () => {
  const migration = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/012_secure_clinic_owner_onboarding.sql'),
    'utf8'
  )
  assert.match(migration, /SECURITY DEFINER/)
  assert.match(migration, /SET search_path = ''/)
  assert.match(migration, /v_user_id uuid := auth\.uid\(\)/)
  assert.match(migration, /v_role IS DISTINCT FROM 'user'/)
  assert.match(migration, /SET role = 'clinic_owner'/)
  assert.match(
    migration,
    /INSERT INTO public\.clinics \([\s\S]*?owner_id,[\s\S]*?\) VALUES \([\s\S]*?v_user_id,/,
  )
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.register_clinic_owner[\s\S]*FROM PUBLIC, anon/)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.register_clinic_owner[\s\S]*TO authenticated/)
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS clinics_owner_name_key/)

  const roleGuard = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/007_fix_protect_profile_role.sql'),
    'utf8'
  )
  assert.match(roleGuard, /current_user IN \('anon', 'authenticated'\)/)
  assert.match(roleGuard, /Unauthorized: user role cannot be modified directly/)
})
