import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  validateClinicOwnerOnboardingInput,
  validateCreateClinicInput,
  validateResubmitClinicInput,
} from '../src/lib/clinics/validation.ts'
import {
  activateClinicAfterOtp,
  addClinicDoctor,
  addClinicDoctors,
  createClinic,
  listMyClinicApplications,
  resubmitClinicApplication,
  updateClinicDoctor,
} from '../src/lib/clinics/service.ts'

const CLINIC_PENDING = '11111111-1111-4111-8111-111111111111'
const CLINIC_APPROVED_ACTIVE = '22222222-2222-4222-8222-222222222222'
const CLINIC_REJECTED = '33333333-3333-4333-8333-333333333333'
const CLINIC_APPROVED_UNVERIFIED = '44444444-4444-4444-8444-444444444444'
const OWNER_ID = '55555555-5555-4555-8555-555555555555'
const DOCTOR_ROW_ID = '66666666-6666-4666-8666-666666666666'
const DOCTOR_ACTOR_ID = '77777777-7777-4777-8777-777777777777'
const SUPER_ADMIN_ID = '99999999-9999-4999-8999-999999999999'

function createApprovalMockSupabase(options: {
  actorId: string
  actorPhoneConfirmed?: boolean
  actorPhone?: string | null
  clinics: Array<Record<string, unknown>>
}) {
  const clinics = options.clinics.map((c) => ({ ...c }))
  const doctors: Array<Record<string, unknown>> = [
    {
      id: DOCTOR_ROW_ID,
      clinic_id: CLINIC_PENDING,
      full_name: 'Dr. Existing',
      is_active: true,
    },
  ]
  const profiles: Record<string, string> = {
    [OWNER_ID]: 'user',
    [DOCTOR_ACTOR_ID]: 'doctor',
    [SUPER_ADMIN_ID]: 'super_admin',
  }

  return {
    profiles,
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'resubmit_clinic_application') {
        const target = clinics.find((c) => c.id === args.p_clinic_id)
        if (!target) {
          return { data: null, error: { code: 'P0002', message: 'Clinic not found.' } }
        }
        if (target.owner_id !== options.actorId && options.actorId !== SUPER_ADMIN_ID) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Only the clinic applicant can resubmit this application.',
            },
          }
        }
        if (target.approval_status !== 'rejected') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Only rejected clinic applications can be resubmitted.',
            },
          }
        }

        target.clinic_name = args.p_clinic_name ?? target.clinic_name
        target.phone_number = args.p_phone_number ?? target.phone_number
        target.admin_mobile_number = args.p_admin_mobile_number ?? target.admin_mobile_number
        target.email = args.p_email ?? target.email
        target.address = args.p_address ?? target.address
        target.city = args.p_city ?? target.city
        target.state = args.p_state ?? target.state
        target.approval_status = 'pending'
        target.is_active = false
        target.admin_otp_verified = false
        target.otp_verified_at = null
        target.rejection_reason = null

        return { data: { ...target }, error: null }
      }

      if (fn === 'complete_clinic_otp_activation') {
        const target = clinics.find((c) => c.id === args.p_clinic_id)
        if (!target) {
          return { data: null, error: { code: 'P0002', message: 'Clinic not found.' } }
        }
        if (target.owner_id !== options.actorId && options.actorId !== SUPER_ADMIN_ID) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Only the registered clinic applicant can activate this clinic.',
            },
          }
        }
        if (target.approval_status !== 'approved') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Clinic must be approved by a Super Admin before OTP activation.',
            },
          }
        }
        if (!options.actorPhoneConfirmed || !options.actorPhone) {
          return {
            data: null,
            error: {
              code: '42501',
              message:
                'Complete OTP verification for the registered clinic admin mobile number before activating.',
            },
          }
        }
        const authDigits = options.actorPhone.replace(/\D/g, '')
        const targetDigits = String(
          target.admin_mobile_number ?? target.phone_number ?? ''
        ).replace(/\D/g, '')
        if (!authDigits || authDigits !== targetDigits) {
          return {
            data: null,
            error: {
              code: '42501',
              message:
                'Verified mobile number does not match the registered clinic admin mobile number.',
            },
          }
        }

        profiles[String(target.owner_id)] = 'clinic_owner'
        target.is_active = true
        target.admin_otp_verified = true
        target.otp_verified_at = '2026-12-08T12:00:00Z'
        return { data: { ...target }, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = []
      let mode: 'select' | 'insert' | 'update' = 'select'
      let payload: unknown = null

      const chain: Record<string, unknown> = {
        select() {
          return chain
        },
        insert(input: unknown) {
          mode = 'insert'
          payload = input
          return chain
        },
        update(input: unknown) {
          mode = 'update'
          payload = input
          return chain
        },
        eq(col: string, val: unknown) {
          filters.push((row) => row[col] === val)
          return chain
        },
        order() {
          const store =
            table === 'clinics'
              ? clinics
              : table === 'doctors'
                ? doctors
                : []
          const matched = store.filter((row) => filters.every((fn) => fn(row)))
          return Promise.resolve({ data: matched.map((r) => ({ ...r })), error: null })
        },
        async single() {
          if (table === 'clinics' && mode === 'insert') {
            const row = {
              id: CLINIC_PENDING,
              ...(payload as Record<string, unknown>),
            }
            clinics.push(row)
            return { data: row, error: null }
          }
          if (table === 'doctors' && mode === 'insert') {
            const row = {
              id: '88888888-8888-4888-8888-888888888888',
              ...(payload as Record<string, unknown>),
            }
            doctors.push(row)
            return { data: row, error: null }
          }
          return { data: null, error: null }
        },
        async maybeSingle() {
          const store = table === 'clinics' ? clinics : doctors
          const matched = store.find((row) => filters.every((fn) => fn(row)))
          if (!matched) return { data: null, error: null }
          if (mode === 'update') {
            Object.assign(matched, payload as Record<string, unknown>)
          }
          return { data: { ...matched }, error: null }
        },
      }
      return chain
    },
  } as unknown as SupabaseClient & { profiles: Record<string, string> }
}

test('approval validation rejects client tampering on approval, active, and OTP verification fields', () => {
  const createTamper = validateCreateClinicInput({
    clinic_name: 'Care Clinic',
    phone_number: '+919876543210',
    approval_status: 'approved',
  })
  assert.equal(createTamper.ok, false)

  const otpTamper = validateCreateClinicInput({
    clinic_name: 'Care Clinic',
    phone_number: '+919876543210',
    admin_otp_verified: true,
  })
  assert.equal(otpTamper.ok, false)

  const onboardAdminMobile = validateClinicOwnerOnboardingInput({
    clinic_name: 'Care Clinic',
    phone_number: '+919876543210',
    admin_mobile_number: '+919811122233',
    email: 'care@clinic.in',
    address: '12 Main St',
    city: 'Kochi',
    state: 'Kerala',
  })
  assert.equal(onboardAdminMobile.ok, true)
  if (onboardAdminMobile.ok) {
    assert.equal(onboardAdminMobile.data.admin_mobile_number, '+919811122233')
  }

  const resubmitEdited = validateResubmitClinicInput({
    clinic_name: 'Updated Care Clinic',
    admin_mobile_number: '+919876543219',
    city: 'Kochi',
  })
  assert.equal(resubmitEdited.ok, true)
  if (resubmitEdited.ok) {
    assert.equal(resubmitEdited.data.admin_mobile_number, '+919876543219')
  }

  const resubmitTamper = validateResubmitClinicInput({
    approval_status: 'approved',
    is_active: true,
    admin_otp_verified: true,
  })
  assert.equal(resubmitTamper.ok, false)
})

test('pending, approved-awaiting-OTP, rejected, and activated clinic states gate doctor mutations cleanly', async () => {
  const ownerActor = { userId: OWNER_ID, role: 'clinic_owner' as const }
  const superAdminActor = { userId: SUPER_ADMIN_ID, role: 'super_admin' as const }

  const supabase = createApprovalMockSupabase({
    actorId: OWNER_ID,
    clinics: [
      {
        id: CLINIC_APPROVED_ACTIVE,
        clinic_name: 'Activated Clinic',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        approval_status: 'approved',
        is_active: true,
        admin_otp_verified: true,
        rejection_reason: null,
      },
      {
        id: CLINIC_APPROVED_UNVERIFIED,
        clinic_name: 'Approved Awaiting OTP',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        approval_status: 'approved',
        is_active: false,
        admin_otp_verified: false,
        rejection_reason: null,
      },
      {
        id: CLINIC_REJECTED,
        clinic_name: 'Rejected Clinic',
        owner_id: OWNER_ID,
        phone_number: '+919876543211',
        approval_status: 'rejected',
        is_active: false,
        admin_otp_verified: false,
        rejection_reason: 'Missing registration proof',
      },
    ],
  })

  // Pending creation -> forced pending, inactive, unverified OTP
  const created = await createClinic(supabase, ownerActor, {
    clinic_name: 'Pending Clinic',
    phone_number: '+919876543212',
    is_active: true,
  })
  assert.equal(created.ok, true)
  if (created.ok) {
    assert.equal(created.data.approval_status, 'pending')
    assert.equal(created.data.is_active, false)
    assert.equal(created.data.rejection_reason, null)
  }

  // Pending state blocks addClinicDoctor, addClinicDoctors, updateClinicDoctor
  const pendingAdd = await addClinicDoctor(supabase, ownerActor, CLINIC_PENDING, {
    full_name: 'Dr. Pending',
  })
  assert.equal(pendingAdd.ok, false)
  if (!pendingAdd.ok) assert.equal(pendingAdd.status, 403)

  const pendingBatch = await addClinicDoctors(supabase, ownerActor, CLINIC_PENDING, [
    { full_name: 'Dr. Pending Batch' },
  ])
  assert.equal(pendingBatch.ok, false)
  if (!pendingBatch.ok) assert.equal(pendingBatch.status, 403)

  const pendingEdit = await updateClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_PENDING,
    DOCTOR_ROW_ID,
    { is_active: false }
  )
  assert.equal(pendingEdit.ok, false)
  if (!pendingEdit.ok) assert.equal(pendingEdit.status, 403)

  // Approved BEFORE OTP activation STILL blocks doctor management
  const awaitingOtpAdd = await addClinicDoctor(
    supabase,
    ownerActor,
    CLINIC_APPROVED_UNVERIFIED,
    { full_name: 'Dr. Awaiting OTP' }
  )
  assert.equal(awaitingOtpAdd.ok, false)
  if (!awaitingOtpAdd.ok) assert.equal(awaitingOtpAdd.status, 403)

  // Rejected state blocks doctor management
  const rejectedAdd = await addClinicDoctor(supabase, ownerActor, CLINIC_REJECTED, {
    full_name: 'Dr. Rejected',
  })
  assert.equal(rejectedAdd.ok, false)
  if (!rejectedAdd.ok) assert.equal(rejectedAdd.status, 403)

  // Approved AND OTP-activated state unlocks doctor management
  const approvedAdd = await addClinicDoctor(supabase, ownerActor, CLINIC_APPROVED_ACTIVE, {
    full_name: 'Dr. Approved',
  })
  assert.equal(approvedAdd.ok, true)
  if (approvedAdd.ok) assert.equal(approvedAdd.status, 201)

  // Super Admin bypasses owner gate
  const adminAdd = await addClinicDoctor(supabase, superAdminActor, CLINIC_PENDING, {
    full_name: 'Dr. Admin Added',
  })
  assert.equal(adminAdd.ok, true)
})

test('post-approval OTP activation verifies approval + OTP match, assigns clinic_owner role, and activates clinic', async () => {
  const patientApplicant = { userId: OWNER_ID, role: 'user' as const }
  const doctorActor = { userId: DOCTOR_ACTOR_ID, role: 'doctor' as const }

  const unconfirmedSupabase = createApprovalMockSupabase({
    actorId: OWNER_ID,
    actorPhoneConfirmed: false,
    actorPhone: null,
    clinics: [
      {
        id: CLINIC_PENDING,
        clinic_name: 'Pending Clinic',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        admin_mobile_number: '+919876543210',
        approval_status: 'pending',
        is_active: false,
        admin_otp_verified: false,
      },
      {
        id: CLINIC_APPROVED_UNVERIFIED,
        clinic_name: 'Approved Care',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        admin_mobile_number: '+919876543210',
        approval_status: 'approved',
        is_active: false,
        admin_otp_verified: false,
      },
    ],
  })

  // Applicant (role=user) can inspect their submitted clinic applications
  const myApps = await listMyClinicApplications(unconfirmedSupabase, patientApplicant)
  assert.equal(myApps.ok, true)
  if (myApps.ok) assert.equal(myApps.data.length, 2)

  // Doctors cannot list/activate clinic owner applications
  const docDenied = await activateClinicAfterOtp(
    unconfirmedSupabase,
    doctorActor,
    CLINIC_APPROVED_UNVERIFIED
  )
  assert.equal(docDenied.ok, false)
  if (!docDenied.ok) assert.equal(docDenied.status, 403)

  // Cannot activate a pending clinic
  const pendingActivate = await activateClinicAfterOtp(
    unconfirmedSupabase,
    patientApplicant,
    CLINIC_PENDING
  )
  assert.equal(pendingActivate.ok, false)
  if (!pendingActivate.ok) assert.equal(pendingActivate.status, 409)

  // Cannot activate approved clinic while OTP phone is unconfirmed
  const unverifiedActivate = await activateClinicAfterOtp(
    unconfirmedSupabase,
    patientApplicant,
    CLINIC_APPROVED_UNVERIFIED
  )
  assert.equal(unverifiedActivate.ok, false)
  if (!unverifiedActivate.ok) assert.equal(unverifiedActivate.status, 403)
  assert.equal(unconfirmedSupabase.profiles[OWNER_ID], 'user')

  // Mismatched confirmed mobile number is blocked
  const mismatchedSupabase = createApprovalMockSupabase({
    actorId: OWNER_ID,
    actorPhoneConfirmed: true,
    actorPhone: '+919000000000',
    clinics: [
      {
        id: CLINIC_APPROVED_UNVERIFIED,
        clinic_name: 'Approved Care',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        admin_mobile_number: '+919876543210',
        approval_status: 'approved',
        is_active: false,
        admin_otp_verified: false,
      },
    ],
  })
  const mismatchRes = await activateClinicAfterOtp(
    mismatchedSupabase,
    patientApplicant,
    CLINIC_APPROVED_UNVERIFIED
  )
  assert.equal(mismatchRes.ok, false)
  if (!mismatchRes.ok) assert.equal(mismatchRes.status, 403)

  // Matching confirmed admin OTP activates clinic and assigns clinic_owner role
  const verifiedSupabase = createApprovalMockSupabase({
    actorId: OWNER_ID,
    actorPhoneConfirmed: true,
    actorPhone: '919876543210',
    clinics: [
      {
        id: CLINIC_APPROVED_UNVERIFIED,
        clinic_name: 'Approved Care',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        admin_mobile_number: '+919876543210',
        approval_status: 'approved',
        is_active: false,
        admin_otp_verified: false,
      },
    ],
  })
  const activated = await activateClinicAfterOtp(
    verifiedSupabase,
    patientApplicant,
    CLINIC_APPROVED_UNVERIFIED
  )
  assert.equal(activated.ok, true)
  if (activated.ok) {
    assert.equal(activated.status, 200)
    assert.equal(activated.data.is_active, true)
    assert.equal(activated.data.admin_otp_verified, true)
    assert.equal(verifiedSupabase.profiles[OWNER_ID], 'clinic_owner')
  }
})

test('resubmitClinicApplication supports patient applicant resubmission and rejects doctor/invalid transitions', async () => {
  const applicantActor = { userId: OWNER_ID, role: 'user' as const }
  const doctorActor = { userId: DOCTOR_ACTOR_ID, role: 'doctor' as const }

  const supabase = createApprovalMockSupabase({
    actorId: OWNER_ID,
    clinics: [
      {
        id: CLINIC_REJECTED,
        clinic_name: 'Rejected Clinic',
        owner_id: OWNER_ID,
        phone_number: '+919876543211',
        admin_mobile_number: '+919876543211',
        email: 'old@example.com',
        address: 'Old St',
        city: 'Kochi',
        state: 'Kerala',
        approval_status: 'rejected',
        is_active: false,
        admin_otp_verified: false,
        rejection_reason: 'Incomplete clinic address',
      },
      {
        id: CLINIC_APPROVED_ACTIVE,
        clinic_name: 'Approved Clinic',
        owner_id: OWNER_ID,
        phone_number: '+919876543210',
        approval_status: 'approved',
        is_active: true,
        admin_otp_verified: true,
        rejection_reason: null,
      },
    ],
  })

  const forbiddenRole = await resubmitClinicApplication(
    supabase,
    doctorActor,
    CLINIC_REJECTED,
    {}
  )
  assert.equal(forbiddenRole.ok, false)
  if (!forbiddenRole.ok) assert.equal(forbiddenRole.status, 403)

  const conflictResubmit = await resubmitClinicApplication(
    supabase,
    applicantActor,
    CLINIC_APPROVED_ACTIVE,
    {}
  )
  assert.equal(conflictResubmit.ok, false)
  if (!conflictResubmit.ok) assert.equal(conflictResubmit.status, 409)

  const resubmitted = await resubmitClinicApplication(
    supabase,
    applicantActor,
    CLINIC_REJECTED,
    { address: 'MG Road, Suite 4', admin_mobile_number: '+919876543219' }
  )
  assert.equal(resubmitted.ok, true)
  if (resubmitted.ok) {
    assert.equal(resubmitted.status, 200)
    assert.equal(resubmitted.data.approval_status, 'pending')
    assert.equal(resubmitted.data.is_active, false)
    assert.equal(resubmitted.data.rejection_reason, null)
    assert.equal(resubmitted.data.admin_mobile_number, '+919876543219')
  }
})

test('migration 016 enforces no OTP requirement at submit, no premature promotion, and secure OTP activation RPC', () => {
  const migrationPath = path.join(
    process.cwd(),
    'supabase',
    'migrations',
    '016_post_approval_otp_activation.sql'
  )
  const sql = fs.readFileSync(migrationPath, 'utf8')
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.register_clinic_owner/)
  assert.doesNotMatch(sql, /Verify your mobile number before registering a clinic/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.complete_clinic_otp_activation/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.complete_clinic_otp_activation/)
  assert.match(sql, /c\.admin_otp_verified = true/)

  const approvalsRoute = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'admin', 'clinic-approvals', 'route.ts'),
    'utf8'
  )
  assert.match(approvalsRoute, /profiles!clinics_owner_id_fkey\(id, full_name, mobile_number\)/)
  assert.doesNotMatch(approvalsRoute, /profiles!clinics_owner_id_fkey\([^)]*phone_number/)
})
