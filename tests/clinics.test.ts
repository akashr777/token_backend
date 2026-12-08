import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  isValidUuid,
  validateCreateClinicInput,
  validateCreateDoctorInput,
  validateUpdateClinicInput,
  validateUpdateDoctorInput,
} from '../src/lib/clinics/validation.ts'
import {
  addClinicDoctor,
  addClinicDoctors,
  createClinic,
  getClinicDoctorById,
  getManagedClinicById,
  listClinicDoctors,
  listManagedClinics,
  resolveAuthenticatedActor,
  updateClinicDoctor,
  updateManagedClinic,
} from '../src/lib/clinics/service.ts'
import { mapDatabaseError } from '../src/lib/http/db-errors.ts'

const CLINIC_A = '11111111-1111-4111-8111-111111111111'
const CLINIC_B = '22222222-2222-4222-8222-222222222222'
const OWNER_A = '33333333-3333-4333-8333-333333333333'
const DOCTOR_USER = '44444444-4444-4444-8444-444444444444'
const DOCTOR_USER_2 = '44444444-4444-4444-8444-444444444445'
const PATIENT_USER = '77777777-7777-4777-8777-777777777777'
const OTHER_OWNER_USER = '88888888-8888-4888-8888-888888888888'
const SUPER_ADMIN_USER = '99999999-9999-4999-8999-999999999999'
const MISSING_PROFILE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DOCTOR_ROW_1 = '55555555-5555-4555-8555-555555555555'
const DOCTOR_ROW_2 = '66666666-6666-4666-8666-666666666666'

function createFakeSupabase(options: {
  userId?: string | null
  role?: string
  profiles?: Array<{ id: string; role: string }>
  clinics?: Array<Record<string, unknown>>
  doctors?: Array<Record<string, unknown>>
  insertError?: { code: string; message: string } | null
}) {
  const clinics = [...(options.clinics ?? [])]
  const doctors = [...(options.doctors ?? [])]
  const profiles = [...(options.profiles ?? [])]
  if (options.userId && !profiles.some((p) => p.id === options.userId)) {
    profiles.push({ id: options.userId, role: options.role ?? 'user' })
  }
  let doctorSeq = doctors.length

  return {
    auth: {
      async getUser() {
        if (!options.userId) {
          return { data: { user: null }, error: { message: 'Not authenticated' } }
        }
        return { data: { user: { id: options.userId } }, error: null }
      },
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'check_doctor_profile_eligibility') {
        const caller = profiles.find((p) => p.id === options.userId)
        if (!caller || (caller.role !== 'clinic_owner' && caller.role !== 'super_admin')) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Only clinic owners or super admins can validate doctor profiles',
            },
          }
        }
        const target = profiles.find((p) => p.id === args.p_profile_id)
        if (!target) return { data: 'not_found', error: null }
        if (target.role !== 'doctor') return { data: 'invalid_role', error: null }
        return { data: 'eligible', error: null }
      }
      if (fn === 'approve_clinic_application') {
        const clinic = clinics.find((c) => c.id === args.p_clinic_id)
        if (!clinic) {
          return { data: null, error: { code: 'P0002', message: 'Clinic not found.' } }
        }
        clinic.approval_status = 'approved'
        clinic.is_active = false
        clinic.admin_otp_verified = false
        clinic.rejection_reason = null
        return { data: clinic, error: null }
      }
      if (fn === 'complete_clinic_otp_activation') {
        const clinic = clinics.find((c) => c.id === args.p_clinic_id)
        if (!clinic) {
          return { data: null, error: { code: 'P0002', message: 'Clinic not found.' } }
        }
        clinic.is_active = true
        clinic.admin_otp_verified = true
        return { data: clinic, error: null }
      }
      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = []
      let mode: 'select' | 'insert' | 'update' = 'select'
      let writePayload: unknown = null

      const chain: Record<string, unknown> = {
        select() {
          return chain
        },
        insert(payload: unknown) {
          mode = 'insert'
          writePayload = payload
          return chain
        },
        update(payload: unknown) {
          mode = 'update'
          writePayload = payload
          return chain
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val)
          return chain
        },
        neq(col: string, val: unknown) {
          filters.push((row) => row[col] !== val)
          return chain
        },
        in(col: string, vals: unknown[]) {
          filters.push((row) => vals.includes(row[col]))
          return chain
        },
        order() {
          return chain
        },
        limit() {
          return chain
        },
        async single() {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Record<string, unknown>[]
          if (!rows || rows.length === 0) {
            return { data: null, error: { code: 'PGRST116', message: 'Not found' } }
          }
          return { data: rows[0], error: null }
        },
        async maybeSingle() {
          const res = await exec()
          if (res.error) return { data: null, error: res.error }
          const rows = res.data as Record<string, unknown>[]
          return { data: rows[0] ?? null, error: null }
        },
        then(
          onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return exec().then(onFulfilled, onRejected)
        },
      }

      async function exec(): Promise<{ data: unknown; error: unknown }> {
        if (table === 'profiles') {
          if (!options.userId) return { data: [], error: null }
          const caller = profiles.find((p) => p.id === options.userId)
          // Mimic public.profiles RLS: super_admin sees all; others only own or linked clinic team
          const visibleProfiles = profiles.filter((p) => {
            if (caller?.role === 'super_admin') return true
            if (p.id === options.userId) return true
            return doctors.some(
              (d) =>
                d.profile_id === p.id &&
                clinics.some((c) => c.id === d.clinic_id && c.owner_id === options.userId)
            )
          })
          const matchedProfiles = visibleProfiles.filter((row) =>
            filters.every((fn) => fn(row as unknown as Record<string, unknown>))
          )
          return { data: matchedProfiles, error: null }
        }

        const store = table === 'clinics' ? clinics : doctors

        if (mode === 'insert') {
          if (options.insertError) {
            return { data: null, error: options.insertError }
          }
          const items = Array.isArray(writePayload) ? writePayload : [writePayload]
          const inserted: Array<Record<string, unknown>> = []
          for (const item of items) {
            const rec = item as Record<string, unknown>
            if (table === 'doctors' && rec.profile_id != null) {
              const target = profiles.find((p) => p.id === rec.profile_id)
              if (!target) {
                return {
                  data: null,
                  error: { code: '23503', message: 'Referenced profile does not exist' },
                }
              }
              if (target.role !== 'doctor') {
                return {
                  data: null,
                  error: {
                    code: '23514',
                    message: "Only profiles with role = 'doctor' can be linked to a doctor record",
                  },
                }
              }
              const dup = [...doctors, ...inserted].some(
                (d) => d.clinic_id === rec.clinic_id && d.profile_id === rec.profile_id
              )
              if (dup) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message:
                      'duplicate key value violates unique constraint "doctors_clinic_id_profile_id_key"',
                  },
                }
              }
            }
            const nextId =
              table === 'clinics'
                ? CLINIC_A
                : doctorSeq++ === 0
                  ? DOCTOR_ROW_1
                  : doctorSeq === 2
                    ? DOCTOR_ROW_2
                    : `55555555-5555-4555-8555-5555555555${String(doctorSeq).padStart(2, '0')}`
            inserted.push({
              id: nextId,
              is_active: true,
              can_manage_queue: true,
              created_at: '2026-12-07T10:00:00Z',
              ...rec,
            })
          }
          store.push(...inserted)
          return { data: inserted, error: null }
        }

        const matched = store.filter((row) => filters.every((fn) => fn(row)))

        if (mode === 'update') {
          const patch = writePayload as Record<string, unknown>
          for (const row of matched) {
            if (table === 'doctors' && patch.profile_id != null) {
              const target = profiles.find((p) => p.id === patch.profile_id)
              if (!target) {
                return {
                  data: null,
                  error: { code: '23503', message: 'Referenced profile does not exist' },
                }
              }
              if (target.role !== 'doctor') {
                return {
                  data: null,
                  error: {
                    code: '23514',
                    message: "Only profiles with role = 'doctor' can be linked to a doctor record",
                  },
                }
              }
              const dup = doctors.some(
                (d) =>
                  d.id !== row.id &&
                  d.clinic_id === row.clinic_id &&
                  d.profile_id === patch.profile_id
              )
              if (dup) {
                return {
                  data: null,
                  error: {
                    code: '23505',
                    message:
                      'duplicate key value violates unique constraint "doctors_clinic_id_profile_id_key"',
                  },
                }
              }
            }
          }
          const updated = matched.map((row) => {
            Object.assign(row, patch)
            return { ...row }
          })
          return { data: updated, error: null }
        }

        return { data: matched, error: null }
      }

      return chain
    },
  } as unknown as Parameters<typeof resolveAuthenticatedActor>[0]
}

test('validation rejects invalid clinic and doctor inputs and accepts valid ones', () => {
  assert.equal(isValidUuid(CLINIC_A), true)
  assert.equal(isValidUuid('not-a-uuid'), false)

  assert.equal(validateCreateClinicInput(null).ok, false)
  assert.equal(
    validateCreateClinicInput({ clinic_name: 'A', phone_number: '123' }).ok,
    false
  )

  const validClinic = validateCreateClinicInput({
    clinic_name: '  Kochi Care Clinic  ',
    phone_number: '+91 9876543210',
    email: 'INFO@KOCHICARE.IN',
    city: 'Kochi',
  })
  assert.equal(validClinic.ok, true)
  if (validClinic.ok) {
    assert.equal(validClinic.data.clinic_name, 'Kochi Care Clinic')
    assert.equal(validClinic.data.email, 'info@kochicare.in')
  }

  assert.equal(validateUpdateClinicInput({}).ok, false)
  assert.equal(validateUpdateClinicInput({ owner_id: OWNER_A }).ok, false)

  assert.equal(validateCreateDoctorInput({ full_name: 'D' }).ok, false)
  assert.equal(
    validateCreateDoctorInput({ full_name: 'Dr. Nair', profile_id: 'bad-uuid' }).ok,
    false
  )
  const validDoctor = validateCreateDoctorInput({
    full_name: 'Dr. Meera Nair',
    specialization: 'Pediatrics',
    email: 'meera@clinic.in',
    can_manage_queue: true,
  })
  assert.equal(validDoctor.ok, true)

  assert.equal(validateUpdateDoctorInput({ clinic_id: CLINIC_B }).ok, false)
  assert.equal(validateUpdateDoctorInput({ is_active: 'yes' }).ok, false)
  assert.equal(validateUpdateDoctorInput({ is_active: false }).ok, true)
})

test('resolveAuthenticatedActor enforces authentication', async () => {
  const unauthClient = createFakeSupabase({ userId: null })
  const res = await resolveAuthenticatedActor(unauthClient)
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.status, 401)
})

test('clinic owner can create, view, update clinic and add, edit, activate, deactivate, list doctors', async () => {
  const supabase = createFakeSupabase({
    userId: OWNER_A,
    role: 'clinic_owner',
    clinics: [],
    doctors: [],
  })
  const actor = { userId: OWNER_A, role: 'clinic_owner' as const }

  // 1. Create clinic (spoofed owner_id is ignored and clinic starts pending/inactive)
  const createdClinic = await createClinic(supabase, actor, {
    clinic_name: 'Sunrise Clinic',
    phone_number: '+919876543210',
    owner_id: DOCTOR_USER,
    is_active: true,
  })
  assert.equal(createdClinic.ok, true)
  if (!createdClinic.ok) return
  assert.equal(createdClinic.status, 201)
  assert.equal(createdClinic.data.owner_id, OWNER_A)
  assert.equal(createdClinic.data.approval_status, 'pending')
  assert.equal(createdClinic.data.is_active, false)

  // 2. View and update own clinic
  const listed = await listManagedClinics(supabase, actor)
  assert.equal(listed.ok, true)
  if (listed.ok) assert.equal(listed.data.length, 1)

  const fetched = await getManagedClinicById(supabase, actor, CLINIC_A)
  assert.equal(fetched.ok, true)

  const updatedClinic = await updateManagedClinic(supabase, actor, CLINIC_A, {
    city: 'Thrissur',
  })
  assert.equal(updatedClinic.ok, true)
  if (updatedClinic.ok) assert.equal(updatedClinic.data.city, 'Thrissur')

  // 3. Cannot add doctors before Super Admin approval
  const blockedBeforeApproval = await addClinicDoctors(supabase, actor, CLINIC_A, [
    { full_name: 'Dr. Blocked', specialization: 'General Medicine' },
  ])
  assert.equal(blockedBeforeApproval.ok, false)
  if (!blockedBeforeApproval.ok) assert.equal(blockedBeforeApproval.status, 403)

  // Simulate Super Admin approval (stays locked until admin OTP activation)
  await supabase.rpc('approve_clinic_application', { p_clinic_id: CLINIC_A })
  const blockedBeforeOtp = await addClinicDoctors(supabase, actor, CLINIC_A, [
    { full_name: 'Dr. Pre-OTP', specialization: 'General Medicine' },
  ])
  assert.equal(blockedBeforeOtp.ok, false)
  if (!blockedBeforeOtp.ok) assert.equal(blockedBeforeOtp.status, 403)

  // Complete admin mobile OTP verification unlocking doctor/session management
  await supabase.rpc('complete_clinic_otp_activation', { p_clinic_id: CLINIC_A })

  // 4. Add multiple doctors after approval
  const addedBatch = await addClinicDoctors(supabase, actor, CLINIC_A, [
    { full_name: 'Dr. Arjun Das', specialization: 'Cardiology' },
    { full_name: 'Dr. Priya Nair', specialization: 'Dermatology' },
  ])
  assert.equal(addedBatch.ok, true)
  if (addedBatch.ok) assert.equal(addedBatch.data.length, 2)

  // 4. List, edit, deactivate, and re-activate doctor
  const listAll = await listClinicDoctors(supabase, actor, CLINIC_A)
  assert.equal(listAll.ok, true)
  if (listAll.ok) assert.equal(listAll.data.length, 2)

  const deactivated = await updateClinicDoctor(
    supabase,
    actor,
    CLINIC_A,
    DOCTOR_ROW_1,
    { is_active: false, specialization: 'Interventional Cardiology' }
  )
  assert.equal(deactivated.ok, true)
  if (deactivated.ok) {
    assert.equal(deactivated.data.is_active, false)
    assert.equal(deactivated.data.specialization, 'Interventional Cardiology')
  }

  const activeOnly = await listClinicDoctors(supabase, actor, CLINIC_A, {
    isActive: true,
  })
  assert.equal(activeOnly.ok, true)
  if (activeOnly.ok) assert.equal(activeOnly.data.length, 1)

  const reactivated = await updateClinicDoctor(
    supabase,
    actor,
    CLINIC_A,
    DOCTOR_ROW_1,
    { is_active: true }
  )
  assert.equal(reactivated.ok, true)
  if (reactivated.ok) assert.equal(reactivated.data.is_active, true)

  const singleDoc = await getClinicDoctorById(supabase, actor, CLINIC_A, DOCTOR_ROW_1)
  assert.equal(singleDoc.ok, true)
})

test('doctor cannot access or modify unassigned clinics or manage doctors', async () => {
  const supabase = createFakeSupabase({
    userId: DOCTOR_USER,
    role: 'doctor',
    clinics: [
      { id: CLINIC_A, clinic_name: 'Assigned Clinic', owner_id: OWNER_A, approval_status: 'approved', is_active: true },
      { id: CLINIC_B, clinic_name: 'Other Clinic', owner_id: OWNER_A, approval_status: 'approved', is_active: true },
    ],
    doctors: [
      {
        id: DOCTOR_ROW_1,
        clinic_id: CLINIC_A,
        full_name: 'Dr. Assigned',
        profile_id: DOCTOR_USER,
        is_active: true,
      },
    ],
  })
  const actor = { userId: DOCTOR_USER, role: 'doctor' as const }

  // Assigned clinic appears; unassigned clinic does NOT
  const clinics = await listManagedClinics(supabase, actor)
  assert.equal(clinics.ok, true)
  if (clinics.ok) {
    assert.equal(clinics.data.length, 1)
    assert.equal(clinics.data[0].id, CLINIC_A)
  }

  const assignedView = await getManagedClinicById(supabase, actor, CLINIC_A)
  assert.equal(assignedView.ok, true)

  const unassignedView = await getManagedClinicById(supabase, actor, CLINIC_B)
  assert.equal(unassignedView.ok, false)
  if (!unassignedView.ok) assert.equal(unassignedView.status, 403)

  const unassignedDoctors = await listClinicDoctors(supabase, actor, CLINIC_B)
  assert.equal(unassignedDoctors.ok, false)
  if (!unassignedDoctors.ok) assert.equal(unassignedDoctors.status, 403)

  // Doctors cannot modify even assigned clinics or add/edit doctors
  const updateAssigned = await updateManagedClinic(supabase, actor, CLINIC_A, {
    clinic_name: 'Hacked',
  })
  assert.equal(updateAssigned.ok, false)
  if (!updateAssigned.ok) assert.equal(updateAssigned.status, 403)

  const addDoc = await addClinicDoctor(supabase, actor, CLINIC_A, {
    full_name: 'Unauthorized Doc',
  })
  assert.equal(addDoc.ok, false)
  if (!addDoc.ok) assert.equal(addDoc.status, 403)

  const editDoc = await updateClinicDoctor(supabase, actor, CLINIC_A, DOCTOR_ROW_1, {
    is_active: false,
  })
  assert.equal(editDoc.ok, false)
  if (!editDoc.ok) assert.equal(editDoc.status, 403)
})

test('patient role is blocked and Postgres RLS/constraint errors map cleanly', async () => {
  const supabase = createFakeSupabase({
    userId: '77777777-7777-4777-8777-777777777777',
    role: 'user',
    insertError: { code: '42501', message: 'new row violates row-level security policy' },
  })
  const patientActor = {
    userId: '77777777-7777-4777-8777-777777777777',
    role: 'user' as const,
  }

  const listRes = await listManagedClinics(supabase, patientActor)
  assert.equal(listRes.ok, false)
  if (!listRes.ok) assert.equal(listRes.status, 403)

  // Direct createClinic hits RLS 42501 -> mapped to 403
  const createRes = await createClinic(supabase, patientActor, {
    clinic_name: 'Illegal Clinic',
    phone_number: '+919876543210',
  })
  assert.equal(createRes.ok, false)
  if (!createRes.ok) assert.equal(createRes.status, 403)

  assert.equal(mapDatabaseError({ code: '42501' }).status, 403)
  assert.equal(mapDatabaseError({ code: '23505' }).status, 409)
  assert.equal(mapDatabaseError({ code: '23503' }).status, 400)
  assert.equal(mapDatabaseError({ code: 'PGRST116' }).status, 404)
})

test('clinic backend files never reference service_role or secret keys', () => {
  const dirsToCheck = [
    path.resolve(process.cwd(), 'src/lib/clinics'),
    path.resolve(process.cwd(), 'src/lib/http'),
    path.resolve(process.cwd(), 'src/app/api/clinics'),
  ]

  function walk(dir: string, acc: string[]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, acc)
      else acc.push(full)
    }
  }

  const files: string[] = []
  for (const dir of dirsToCheck) walk(dir, files)
  assert.ok(files.length >= 8)

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    assert.equal(
      /service_role|sb_secret_|SUPABASE_SERVICE_ROLE_KEY/i.test(content),
      false,
      `Forbidden secret reference found in ${file}`
    )
  }
})

test('doctor profile validation allows role=doctor, rejects patient/non-doctor/invalid IDs, and prevents duplicate assignment within a clinic', async () => {
  const supabase = createFakeSupabase({
    userId: OWNER_A,
    role: 'clinic_owner',
    profiles: [
      { id: OWNER_A, role: 'clinic_owner' },
      { id: DOCTOR_USER, role: 'doctor' },
      { id: DOCTOR_USER_2, role: 'doctor' },
      { id: PATIENT_USER, role: 'user' },
      { id: OTHER_OWNER_USER, role: 'clinic_owner' },
    ],
    clinics: [
      { id: CLINIC_A, clinic_name: 'Kochi Clinic', owner_id: OWNER_A, approval_status: 'approved', is_active: true },
      { id: CLINIC_B, clinic_name: 'Calicut Clinic', owner_id: OWNER_A, approval_status: 'approved', is_active: true },
    ],
    doctors: [],
  })
  const ownerActor = { userId: OWNER_A, role: 'clinic_owner' as const }

  // 1. Valid doctor profile on create (even when not yet linked to owner's clinics under profiles RLS)
  const createdValid = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Valid Doctor',
    profile_id: DOCTOR_USER,
  })
  assert.equal(createdValid.ok, true)
  if (createdValid.ok) assert.equal(createdValid.data.profile_id, DOCTOR_USER)

  // 2. Same valid doctor profile CAN be assigned to a second clinic (multi-clinic support)
  const createdMultiClinic = await addClinicDoctor(supabase, ownerActor, CLINIC_B, {
    full_name: 'Dr. Valid Doctor (Calicut)',
    profile_id: DOCTOR_USER,
  })
  assert.equal(createdMultiClinic.ok, true)

  // 3. Duplicate doctor assignment in the SAME clinic is blocked with 409
  const dupSingle = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Duplicate Same Clinic',
    profile_id: DOCTOR_USER,
  })
  assert.equal(dupSingle.ok, false)
  if (!dupSingle.ok) assert.equal(dupSingle.status, 409)

  // 4. Duplicate profile_id inside a single batch create is blocked with 409
  const dupBatch = await addClinicDoctors(supabase, ownerActor, CLINIC_A, [
    { full_name: 'Dr. Batch 1', profile_id: DOCTOR_USER_2 },
    { full_name: 'Dr. Batch 2', profile_id: DOCTOR_USER_2 },
  ])
  assert.equal(dupBatch.ok, false)
  if (!dupBatch.ok) assert.equal(dupBatch.status, 409)

  // 5. Patient profile (role = 'user') & clinic_owner profile rejected on create
  const patientOnCreate = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Patient',
    profile_id: PATIENT_USER,
  })
  assert.equal(patientOnCreate.ok, false)
  if (!patientOnCreate.ok) assert.equal(patientOnCreate.status, 400)

  const ownerProfileOnCreate = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Clinic Owner',
    profile_id: OTHER_OWNER_USER,
  })
  assert.equal(ownerProfileOnCreate.ok, false)
  if (!ownerProfileOnCreate.ok) assert.equal(ownerProfileOnCreate.status, 400)

  // 6. Invalid UUID & nonexistent profile UUID rejected on create
  const badUuidOnCreate = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Bad UUID',
    profile_id: 'not-a-uuid',
  })
  assert.equal(badUuidOnCreate.ok, false)
  if (!badUuidOnCreate.ok) assert.equal(badUuidOnCreate.status, 400)

  const missingProfileOnCreate = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Missing Profile',
    profile_id: MISSING_PROFILE_ID,
  })
  assert.equal(missingProfileOnCreate.ok, false)
  if (!missingProfileOnCreate.ok) assert.equal(missingProfileOnCreate.status, 400)

  // 7. Create unlinked doctor, then validate update cases
  const unlinkedDoc = await addClinicDoctor(supabase, ownerActor, CLINIC_A, {
    full_name: 'Dr. Unlinked',
    profile_id: null,
  })
  assert.equal(unlinkedDoc.ok, true)
  if (!unlinkedDoc.ok) return

  // Patient profile rejected on update
  const patientOnUpdate = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: PATIENT_USER }
  )
  assert.equal(patientOnUpdate.ok, false)
  if (!patientOnUpdate.ok) assert.equal(patientOnUpdate.status, 400)

  // Invalid / nonexistent profile ID rejected on update
  const badUuidOnUpdate = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: 'invalid-uuid' }
  )
  assert.equal(badUuidOnUpdate.ok, false)
  if (!badUuidOnUpdate.ok) assert.equal(badUuidOnUpdate.status, 400)

  const missingOnUpdate = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: MISSING_PROFILE_ID }
  )
  assert.equal(missingOnUpdate.ok, false)
  if (!missingOnUpdate.ok) assert.equal(missingOnUpdate.status, 400)

  // Duplicate assignment to already-linked DOCTOR_USER in CLINIC_A rejected with 409 on update
  const dupOnUpdate = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: DOCTOR_USER }
  )
  assert.equal(dupOnUpdate.ok, false)
  if (!dupOnUpdate.ok) assert.equal(dupOnUpdate.status, 409)

  // Valid DOCTOR_USER_2 succeeds on update, and re-updating own unchanged profile_id succeeds
  const validOnUpdate = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: DOCTOR_USER_2 }
  )
  assert.equal(validOnUpdate.ok, true)
  if (validOnUpdate.ok) assert.equal(validOnUpdate.data.profile_id, DOCTOR_USER_2)

  const selfUpdateSameProfile = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: DOCTOR_USER_2, specialization: 'General Medicine' }
  )
  assert.equal(selfUpdateSameProfile.ok, true)

  // Unlinking (profile_id: null) also succeeds
  const unlinkDoc = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_A,
    unlinkedDoc.data.id,
    { profile_id: null }
  )
  assert.equal(unlinkDoc.ok, true)
  if (unlinkDoc.ok) assert.equal(unlinkDoc.data.profile_id, null)
})

test('super_admin permissions remain intact for multi-clinic doctor linking while non-doctor roles stay blocked', async () => {
  const supabase = createFakeSupabase({
    userId: SUPER_ADMIN_USER,
    role: 'super_admin',
    profiles: [
      { id: SUPER_ADMIN_USER, role: 'super_admin' },
      { id: DOCTOR_USER, role: 'doctor' },
      { id: PATIENT_USER, role: 'user' },
    ],
    clinics: [
      { id: CLINIC_A, clinic_name: 'Clinic A', owner_id: OWNER_A, is_active: true },
      { id: CLINIC_B, clinic_name: 'Clinic B', owner_id: OWNER_A, is_active: true },
    ],
    doctors: [],
  })
  const adminActor = { userId: SUPER_ADMIN_USER, role: 'super_admin' as const }

  const addClinicADoc = await addClinicDoctor(supabase, adminActor, CLINIC_A, {
    full_name: 'Dr. Admin Linked A',
    profile_id: DOCTOR_USER,
  })
  assert.equal(addClinicADoc.ok, true)

  const addClinicBDoc = await addClinicDoctor(supabase, adminActor, CLINIC_B, {
    full_name: 'Dr. Admin Linked B',
    profile_id: DOCTOR_USER,
  })
  assert.equal(addClinicBDoc.ok, true)

  const rejectPatient = await addClinicDoctor(supabase, adminActor, CLINIC_A, {
    full_name: 'Dr. Admin Patient',
    profile_id: PATIENT_USER,
  })
  assert.equal(rejectPatient.ok, false)
  if (!rejectPatient.ok) assert.equal(rejectPatient.status, 400)
})
