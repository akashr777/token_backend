import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  checkRateLimit,
  resetRateLimiterForTests,
} from '../src/lib/http/rate-limit.ts'
import {
  claimApprovedGuestClinicApplication,
  getGuestClinicApplicationStatus,
  resubmitGuestClinicApplication,
  submitAuthenticatedClinicApplication,
  submitGuestClinicApplication,
  validateGuestResubmitInput,
  validatePublicClinicApplicationInput,
} from '../src/lib/clinics/applications.ts'

const APP_ID = '11111111-1111-4111-8111-111111111111'
const CLINIC_ID = '22222222-2222-4222-8222-222222222222'
const APPLICANT_USER_ID = '33333333-3333-4333-8333-333333333333'
const DOCTOR_USER_ID = '44444444-4444-4444-8444-444444444444'

test('validatePublicClinicApplicationInput rejects honeypot, protected fields, and invalid mobile numbers', () => {
  const bot = validatePublicClinicApplicationInput({
    clinic_name: 'Horizon Clinic',
    phone_number: '+919876543210',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '+919876543210',
    website: 'https://spam.example',
  })
  assert.equal(bot.ok, false)

  const tamperedStatus = validatePublicClinicApplicationInput({
    clinic_name: 'Horizon Clinic',
    phone_number: '+919876543210',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '+919876543210',
    status: 'approved',
  })
  assert.equal(tamperedStatus.ok, false)

  const tamperedClaim = validatePublicClinicApplicationInput({
    clinic_name: 'Horizon Clinic',
    phone_number: '+919876543210',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '+919876543210',
    claimed_clinic_id: CLINIC_ID,
  })
  assert.equal(tamperedClaim.ok, false)

  const badPhone = validatePublicClinicApplicationInput({
    clinic_name: 'Horizon Clinic',
    phone_number: '123',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '999',
  })
  assert.equal(badPhone.ok, false)

  const valid = validatePublicClinicApplicationInput({
    clinic_name: '  Horizon Clinic  ',
    phone_number: '+91 98765 43210',
    admin_full_name: '  Dr. Rajesh Menon ',
    admin_mobile_number: '+919876543210',
    clinic_email: 'CARE@HORIZON.IN',
    admin_email: 'ADMIN@HORIZON.IN',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.equal(valid.data.clinic_name, 'Horizon Clinic')
    assert.equal(valid.data.admin_full_name, 'Dr. Rajesh Menon')
    assert.equal(valid.data.clinic_email, 'care@horizon.in')
    assert.equal(valid.data.admin_email, 'admin@horizon.in')
  }

  assert.equal(validateGuestResubmitInput({ status: 'approved' }).ok, false)
  assert.equal(
    validateGuestResubmitInput({ clinic_name: 'Horizon Clinic v2', city: 'Kochi' }).ok,
    true
  )
})

test('sliding window rate limiter enforces abuse protection limits and resets cleanly', () => {
  resetRateLimiterForTests()
  const key = 'clinic-app:ip:203.0.113.1'
  const opts = { maxRequests: 3, windowMs: 60_000, nowMs: 1_000 }

  assert.equal(checkRateLimit(key, opts).allowed, true)
  assert.equal(checkRateLimit(key, opts).allowed, true)
  assert.equal(checkRateLimit(key, opts).allowed, true)

  const blocked = checkRateLimit(key, opts)
  assert.equal(blocked.allowed, false)
  if (!blocked.allowed) {
    assert.ok(blocked.retryAfterSeconds >= 1)
  }

  // Advances past window -> allowed again
  assert.equal(
    checkRateLimit(key, { maxRequests: 3, windowMs: 60_000, nowMs: 65_000 }).allowed,
    true
  )
  resetRateLimiterForTests()
})

test('guest submission, token status check, rejection resubmission, and post-approval OTP claim workflow', async () => {
  const applications: Array<Record<string, unknown>> = []
  const clinics: Array<Record<string, unknown>> = []
  const profiles: Record<string, string> = {
    [APPLICANT_USER_ID]: 'user',
    [DOCTOR_USER_ID]: 'doctor',
  }
  let currentOtpVerified = false
  let currentPhone: string | null = null
  let currentUid: string | null = null

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'submit_clinic_application') {
        const dup = applications.find(
          (a) =>
            a.status === 'pending' &&
            String(a.clinic_name).toLowerCase() ===
              String(args.p_clinic_name).toLowerCase() &&
            a.admin_mobile_number === args.p_admin_mobile_number
        )
        if (dup) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'An application for this clinic and admin mobile is already pending review.',
            },
          }
        }
        const row = {
          id: APP_ID,
          clinic_name: args.p_clinic_name,
          phone_number: args.p_phone_number,
          admin_full_name: args.p_admin_full_name,
          admin_mobile_number: args.p_admin_mobile_number,
          clinic_email: args.p_clinic_email,
          admin_email: args.p_admin_email,
          address: args.p_address,
          city: args.p_city,
          state: args.p_state,
          status: 'pending',
          rejection_reason: null,
          claimed_clinic_id: null,
          claimed_at: null,
          submitted_at: '2026-12-08T12:00:00Z',
          status_token: 'secret-tracking-token-1234',
        }
        applications.push(row)
        return { data: [row], error: null }
      }

      if (fn === 'get_clinic_application_status') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Clinic application not found.' } }
        }
        if (args.p_status_token !== app.status_token) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'A valid application tracking token or authorized session is required.',
            },
          }
        }
        return { data: [app], error: null }
      }

      if (fn === 'resubmit_guest_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        if (args.p_status_token !== app.status_token) {
          return { data: null, error: { code: '42501', message: 'Invalid token.' } }
        }
        if (app.status !== 'rejected') {
          return {
            data: null,
            error: { code: 'P0001', message: 'Only rejected clinic applications can be resubmitted.' },
          }
        }
        app.clinic_name = args.p_clinic_name ?? app.clinic_name
        app.status = 'pending'
        app.rejection_reason = null
        return { data: app, error: null }
      }

      if (fn === 'claim_approved_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        if (app.status !== 'approved') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Clinic application must be approved by a Super Admin before OTP activation.',
            },
          }
        }
        if (!currentOtpVerified || currentPhone !== app.admin_mobile_number || !currentUid) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Verify OTP using the registered admin mobile number before activating.',
            },
          }
        }
        profiles[currentUid] = 'clinic_owner'
        const clinic = {
          id: CLINIC_ID,
          clinic_name: app.clinic_name,
          owner_id: currentUid,
          phone_number: app.phone_number,
          admin_mobile_number: app.admin_mobile_number,
          approval_status: 'approved',
          is_active: true,
          admin_otp_verified: true,
          rejection_reason: null,
          created_at: '2026-12-08T12:10:00Z',
        }
        clinics.push(clinic)
        app.claimed_clinic_id = CLINIC_ID
        return { data: clinic, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as SupabaseClient

  // 1. Guest submits application with zero auth/OTP -> pending, no clinics created
  const receipt = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'Horizon Care',
    phone_number: '+919876543210',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '+919876543210',
  })
  assert.equal(receipt.ok, true)
  assert.equal(clinics.length, 0)
  if (!receipt.ok) return
  assert.equal(receipt.status, 201)
  assert.equal(receipt.data.status, 'pending')

  // Duplicate pending submission returns 409
  const duplicate = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'Horizon Care',
    phone_number: '+919876543210',
    admin_full_name: 'Dr. Rajesh',
    admin_mobile_number: '+919876543210',
  })
  assert.equal(duplicate.ok, false)
  if (!duplicate.ok) assert.equal(duplicate.status, 409)

  // 2. Status lookup rejects missing/wrong token and allows valid tracking token
  const wrongToken = await getGuestClinicApplicationStatus(fakeSupabase, APP_ID, 'bad-token')
  assert.equal(wrongToken.ok, false)
  if (!wrongToken.ok) assert.equal(wrongToken.status, 403)

  const validStatus = await getGuestClinicApplicationStatus(
    fakeSupabase,
    APP_ID,
    receipt.data.status_token
  )
  assert.equal(validStatus.ok, true)
  if (validStatus.ok) assert.equal(validStatus.data.status, 'pending')

  // 3. Cannot claim while pending
  const claimPending = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claimPending.ok, false)
  if (!claimPending.ok) assert.equal(claimPending.status, 409)

  // 4. Reject then resubmit moves back to pending
  applications[0].status = 'rejected'
  applications[0].rejection_reason = 'Fix clinic name'
  const resubmitted = await resubmitGuestClinicApplication(fakeSupabase, APP_ID, {
    status_token: receipt.data.status_token,
    clinic_name: 'Horizon Polyclinic',
  })
  assert.equal(resubmitted.ok, true)
  if (resubmitted.ok) {
    assert.equal(resubmitted.data.status, 'pending')
    assert.equal(resubmitted.data.clinic_name, 'Horizon Polyclinic')
  }

  // 5. Super Admin approves -> still no clinic created until OTP verification
  applications[0].status = 'approved'
  assert.equal(clinics.length, 0)

  const doctorClaim = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: DOCTOR_USER_ID, role: 'doctor' },
    APP_ID
  )
  assert.equal(doctorClaim.ok, false)
  if (!doctorClaim.ok) assert.equal(doctorClaim.status, 403)

  currentUid = APPLICANT_USER_ID
  currentOtpVerified = false
  const unverifiedClaim = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(unverifiedClaim.ok, false)
  if (!unverifiedClaim.ok) assert.equal(unverifiedClaim.status, 403)

  // 6. Verify admin mobile OTP -> creates active clinic and promotes user to clinic_owner
  currentOtpVerified = true
  currentPhone = '+919876543210'
  const claimed = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claimed.ok, true)
  if (claimed.ok) {
    assert.equal(claimed.status, 200)
    assert.equal(claimed.data.is_active, true)
    assert.equal(claimed.data.approval_status, 'approved')
    assert.equal(claimed.data.admin_otp_verified, true)
    assert.equal(profiles[APPLICANT_USER_ID], 'clinic_owner')
  }
})

test('migration 017 defines guest clinic_applications table, RLS, and claim RPC securely', () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'supabase', 'migrations', '017_guest_clinic_applications.sql'),
    'utf8'
  )
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.clinic_applications/)
  assert.match(sql, /REVOKE ALL ON public\.clinic_applications FROM PUBLIC, anon/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.submit_clinic_application/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.approve_clinic_application_request/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.claim_approved_clinic_application/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.submit_clinic_application[\s\S]*TO anon, authenticated/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.claim_approved_clinic_application[\s\S]*FROM PUBLIC, anon/)
})

test('approved clinic admin without Auth account can activate via OTP with shouldCreateUser:true', async () => {
  const applications: Array<Record<string, unknown>> = []
  const clinics: Array<Record<string, unknown>> = []
  const profiles: Record<string, string> = {}
  let currentOtpVerified = false
  let currentPhone: string | null = null
  let currentUid: string | null = null

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'submit_clinic_application') {
        const row = {
          id: APP_ID,
          clinic_name: args.p_clinic_name,
          phone_number: args.p_phone_number,
          admin_full_name: args.p_admin_full_name,
          admin_mobile_number: args.p_admin_mobile_number,
          status: 'pending',
          rejection_reason: null,
          claimed_clinic_id: null,
          claimed_at: null,
          submitted_at: '2026-12-08T12:00:00Z',
          status_token: 'secret-tracking-token-1234',
        }
        applications.push(row)
        return { data: [row], error: null }
      }

      if (fn === 'claim_approved_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        if (app.status !== 'approved') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Clinic application must be approved by a Super Admin before OTP activation.',
            },
          }
        }
        // Simulate OTP verification with shouldCreateUser:true creating the auth account
        if (!currentOtpVerified || currentPhone !== app.admin_mobile_number || !currentUid) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Verify OTP using the registered admin mobile number before activating.',
            },
          }
        }
        // Create auth account if it doesn't exist (simulating shouldCreateUser:true)
        if (!profiles[currentUid]) {
          profiles[currentUid] = 'user'
        }
        profiles[currentUid] = 'clinic_owner'
        const clinic = {
          id: CLINIC_ID,
          clinic_name: app.clinic_name,
          owner_id: currentUid,
          phone_number: app.phone_number,
          admin_mobile_number: app.admin_mobile_number,
          approval_status: 'approved',
          is_active: true,
          admin_otp_verified: true,
          rejection_reason: null,
          created_at: '2026-12-08T12:10:00Z',
        }
        clinics.push(clinic)
        app.claimed_clinic_id = CLINIC_ID
        return { data: clinic, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as SupabaseClient

  // 1. Guest submits application without auth account
  const receipt = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'New Horizon Clinic',
    phone_number: '+918086646352',
    admin_full_name: 'Dr. Sharma',
    admin_mobile_number: '+918086646352',
  })
  assert.equal(receipt.ok, true)
  assert.equal(clinics.length, 0)

  // 2. Super Admin approves
  applications[0].status = 'approved'
  assert.equal(clinics.length, 0)

  // 3. OTP verification creates auth account and activates clinic
  currentUid = APPLICANT_USER_ID
  currentOtpVerified = true
  currentPhone = '+918086646352'
  const claimed = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claimed.ok, true)
  if (claimed.ok) {
    assert.equal(claimed.data.is_active, true)
    assert.equal(claimed.data.admin_otp_verified, true)
    assert.equal(profiles[APPLICANT_USER_ID], 'clinic_owner')
  }
})

test('OTP verification fails with wrong mobile number', async () => {
  const applications: Array<Record<string, unknown>> = []
  let currentOtpVerified = false
  let currentPhone: string | null = null
  let currentUid: string | null = null

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'submit_clinic_application') {
        const row = {
          id: APP_ID,
          clinic_name: args.p_clinic_name,
          phone_number: args.p_phone_number,
          admin_full_name: args.p_admin_full_name,
          admin_mobile_number: '+918086646352',
          status: 'approved',
          rejection_reason: null,
          claimed_clinic_id: null,
          claimed_at: null,
          submitted_at: '2026-12-08T12:00:00Z',
          status_token: 'secret-tracking-token-1234',
        }
        applications.push(row)
        return { data: [row], error: null }
      }

      if (fn === 'claim_approved_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        // Fail if phone number doesn't match
        if (currentPhone !== app.admin_mobile_number) {
          return {
            data: null,
            error: {
              code: '42501',
              message: 'Mobile number does not match registered admin mobile.',
            },
          }
        }
        return { data: null, error: { code: '42501', message: 'Verify OTP first.' } }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as SupabaseClient

  const receipt = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'Test Clinic',
    phone_number: '+918086646352',
    admin_full_name: 'Dr. Test',
    admin_mobile_number: '+918086646352',
  })
  assert.equal(receipt.ok, true)

  // Try to claim with wrong phone number
  currentUid = APPLICANT_USER_ID
  currentOtpVerified = true
  currentPhone = '+919999999999' // Wrong number
  const claim = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claim.ok, false)
  if (!claim.ok) {
    assert.match(claim.message, /Mobile number does not match|permission|Verify OTP/)
  }
})

test('pending and rejected applications cannot be claimed via OTP', async () => {
  const applications: Array<Record<string, unknown>> = []

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'submit_clinic_application') {
        const row = {
          id: APP_ID,
          clinic_name: args.p_clinic_name,
          phone_number: args.p_phone_number,
          admin_full_name: args.p_admin_full_name,
          admin_mobile_number: args.p_admin_mobile_number,
          status: 'pending',
          rejection_reason: null,
          claimed_clinic_id: null,
          claimed_at: null,
          submitted_at: '2026-12-08T12:00:00Z',
          status_token: 'secret-tracking-token-1234',
        }
        applications.push(row)
        return { data: [row], error: null }
      }

      if (fn === 'claim_approved_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        if (app.status !== 'approved') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: 'Clinic application must be approved by a Super Admin before OTP activation.',
            },
          }
        }
        return { data: null, error: { code: '42501', message: 'Verify OTP first.' } }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as SupabaseClient

  const receipt = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'Pending Clinic',
    phone_number: '+918086646352',
    admin_full_name: 'Dr. Pending',
    admin_mobile_number: '+918086646352',
  })
  assert.equal(receipt.ok, true)

  // Try to claim while pending
  const claimPending = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claimPending.ok, false)
  if (!claimPending.ok) {
    assert.match(claimPending.message, /must be approved/)
  }

  // Try to claim while rejected
  applications[0].status = 'rejected'
  applications[0].rejection_reason = 'Incomplete information'
  const claimRejected = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(claimRejected.ok, false)
  if (!claimRejected.ok) {
    assert.match(claimRejected.message, /must be approved/)
  }
})

test('duplicate clinic claim is prevented after successful activation', async () => {
  const applications: Array<Record<string, unknown>> = []
  const clinics: Array<Record<string, unknown>> = []
  const profiles: Record<string, string> = {}

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn === 'submit_clinic_application') {
        const row = {
          id: APP_ID,
          clinic_name: args.p_clinic_name,
          phone_number: args.p_phone_number,
          admin_full_name: args.p_admin_full_name,
          admin_mobile_number: args.p_admin_mobile_number,
          status: 'approved',
          rejection_reason: null,
          claimed_clinic_id: null,
          claimed_at: null,
          submitted_at: '2026-12-08T12:00:00Z',
          status_token: 'secret-tracking-token-1234',
        }
        applications.push(row)
        return { data: [row], error: null }
      }

      if (fn === 'claim_approved_clinic_application') {
        const app = applications.find((a) => a.id === args.p_application_id)
        if (!app) {
          return { data: null, error: { code: 'P0002', message: 'Not found.' } }
        }
        if (app.claimed_clinic_id) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'This clinic application has already been claimed and activated.',
            },
          }
        }
        const clinic = {
          id: CLINIC_ID,
          clinic_name: app.clinic_name,
          owner_id: APPLICANT_USER_ID,
          phone_number: app.phone_number,
          admin_mobile_number: app.admin_mobile_number,
          approval_status: 'approved',
          is_active: true,
          admin_otp_verified: true,
          rejection_reason: null,
          created_at: '2026-12-08T12:10:00Z',
        }
        clinics.push(clinic)
        app.claimed_clinic_id = CLINIC_ID
        profiles[APPLICANT_USER_ID] = 'clinic_owner'
        return { data: clinic, error: null }
      }

      return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
    },
  } as unknown as SupabaseClient

  const receipt = await submitAuthenticatedClinicApplication(
          fakeSupabase,
          { userId: APPLICANT_USER_ID, role: 'user' },
          {
    clinic_name: 'Unique Clinic',
    phone_number: '+918086646352',
    admin_full_name: 'Dr. Unique',
    admin_mobile_number: '+918086646352',
  })
  assert.equal(receipt.ok, true)

  // First successful claim
  const firstClaim = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(firstClaim.ok, true)
  assert.equal(clinics.length, 1)

  // Second claim attempt should fail
  const secondClaim = await claimApprovedGuestClinicApplication(
    fakeSupabase,
    { userId: APPLICANT_USER_ID, role: 'user' },
    APP_ID
  )
  assert.equal(secondClaim.ok, false)
  if (!secondClaim.ok) {
    assert.match(secondClaim.message, /already been claimed|conflicting record|duplicate/)
  }
  assert.equal(clinics.length, 1) // No duplicate clinic created
})

test('submitGuestClinicApplication submits pending application without login and preserves clear 409 conflicts', async () => {
  const applications: Array<Record<string, unknown>> = []
  const activeClinics = [{ admin_mobile_number: '+919876500000', is_active: true }]

  const fakeSupabase = {
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn !== 'submit_clinic_application') {
        return { data: null, error: { code: '42883', message: `Unknown RPC: ${fn}` } }
      }
      const digits = String(args.p_admin_mobile_number ?? '').replace(/\D/g, '')
      const e164 = digits.length === 10 ? `+91${digits}` : `+${digits}`

      if (activeClinics.some((c) => c.is_active && c.admin_mobile_number === e164)) {
        return {
          data: null,
          error: {
            code: '23505',
            message:
              'An active clinic already exists for this admin mobile number. Please sign in with OTP on this number.',
          },
        }
      }

      if (applications.some((a) => a.status === 'pending' && a.admin_mobile_number === e164)) {
        return {
          data: null,
          error: {
            code: '23505',
            message:
              'A clinic application for this admin mobile number is already pending Super Admin review.',
          },
        }
      }

      const row = {
        id: APP_ID,
        clinic_name: args.p_clinic_name,
        status: 'pending',
        admin_full_name: args.p_admin_full_name,
        admin_mobile_number: e164,
        submitted_at: '2026-12-09T14:00:00Z',
        status_token: 'guest-status-token-abc123',
      }
      applications.push(row)
      return { data: [row], error: null }
    },
  } as unknown as SupabaseClient

  // Guest submits with 10-digit local mobile -> normalized to +91... and pending
  const created = await submitGuestClinicApplication(fakeSupabase, {
    clinic_name: 'Carewell Clinic',
    phone_number: '9876543211',
    admin_full_name: 'Meera Nair',
    admin_mobile_number: '9876543211',
  })
  assert.equal(created.ok, true)
  assert.equal(created.status, 201)
  if (created.ok) {
    assert.equal(created.data.status, 'pending')
    assert.equal(created.data.admin_mobile_number, '+919876543211')
    assert.equal(created.data.status_token, 'guest-status-token-abc123')
  }

  // Second pending application for the same admin mobile returns clear 409
  const duplicatePending = await submitGuestClinicApplication(fakeSupabase, {
    clinic_name: 'Different Name Same Mobile',
    phone_number: '+919876543222',
    admin_full_name: 'Meera Nair',
    admin_mobile_number: '+919876543211',
  })
  assert.equal(duplicatePending.ok, false)
  if (!duplicatePending.ok) {
    assert.equal(duplicatePending.status, 409)
    assert.match(duplicatePending.message, /already pending/i)
  }

  // Submitting for an already-active clinic mobile returns clear 409
  const duplicateClinic = await submitGuestClinicApplication(fakeSupabase, {
    clinic_name: 'Existing Clinic Mobile',
    phone_number: '+919876500000',
    admin_full_name: 'Owner Two',
    admin_mobile_number: '+919876500000',
  })
  assert.equal(duplicateClinic.ok, false)
  if (!duplicateClinic.ok) {
    assert.equal(duplicateClinic.status, 409)
    assert.match(duplicateClinic.message, /active clinic already exists/i)
  }
})

test('migration 023 and POST /api/clinic-applications support hybrid guest/auth submission securely', () => {
  const sql = fs.readFileSync(
    path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '023_guest_clinic_applications_support.sql'
    ),
    'utf8'
  )

  assert.match(sql, /idx_clinic_applications_pending_mobile_unique/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.submit_clinic_application/)
  assert.match(sql, /v_applicant_user_id := NULL;/)
  assert.match(sql, /v_admin_digits := private\.normalize_phone_digits\(v_auth_phone\);/)
  assert.match(sql, /An active clinic already exists for this admin mobile number/)
  assert.match(sql, /already pending Super Admin review/)
  assert.equal(/INSERT INTO public\.clinics/.test(sql), false)
  assert.equal(/UPDATE public\.profiles/.test(sql), false)
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.submit_clinic_application[\s\S]*?TO anon, authenticated, service_role/
  )
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.get_clinic_application_status\(uuid, text\) TO anon, authenticated, service_role/
  )
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.resubmit_guest_clinic_application[\s\S]*?TO anon, authenticated, service_role/
  )

  const routeSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'clinic-applications', 'route.ts'),
    'utf8'
  )
  assert.match(routeSource, /checkRateLimit/)
  assert.match(routeSource, /validatePublicClinicApplicationInput/)
  assert.match(routeSource, /submitAuthenticatedClinicApplication/)
  assert.match(routeSource, /submitGuestClinicApplication/)
  assert.equal(routeSource.includes('SUPABASE_SERVICE_ROLE_KEY'), false)
})
