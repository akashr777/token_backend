import { type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { jsonError, jsonOk } from '@/lib/http/responses'
import {
  isValidClinicBookingStatus,
  isValidDateText,
  isValidUuid,
} from '@/lib/clinics/validation'
import { resolveAuthenticatedActor } from '@/lib/clinics/service'
import {
  createClinicBooking,
  listClinicBookings,
  type CreateClinicBookingInput,
} from '@/lib/clinics/team'

type RouteContext = { params: Promise<{ clinicId: string }> }

const PHONE_ALLOWED_REGEX = /^[+\d][\d\s\-().]{6,19}$/
const GENDERS = new Set(['Male', 'Female', 'Other'])

function parseCreateBookingInput(
  body: unknown
): { ok: true; data: CreateClinicBookingInput } | { ok: false; message: string; errors: Record<string, string> } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, message: 'Request body must be a JSON object.', errors: { body: 'Expected JSON object.' } }
  }
  const raw = body as Record<string, unknown>
  const errors: Record<string, string> = {}

  if (!isValidUuid(raw.session_date_id)) {
    errors.session_date_id = 'session_date_id must be a valid UUID.'
  }
  if (raw.booking_type !== 'walk_in' && raw.booking_type !== 'phone') {
    errors.booking_type = 'booking_type must be "walk_in" or "phone".'
  }

  let patientId: string | null = null
  if (raw.patient_id !== undefined && raw.patient_id !== null) {
    if (!isValidUuid(raw.patient_id)) {
      errors.patient_id = 'patient_id must be a valid UUID.'
    } else {
      patientId = raw.patient_id.trim()
    }
  }

  let patient: CreateClinicBookingInput['patient'] = null
  if (raw.patient !== undefined && raw.patient !== null) {
    if (typeof raw.patient !== 'object' || Array.isArray(raw.patient)) {
      errors.patient = 'patient must be an object.'
    } else {
      const p = raw.patient as Record<string, unknown>
      const fullName = typeof p.full_name === 'string' ? p.full_name.trim() : ''
      const mobile = typeof p.mobile_number === 'string' ? p.mobile_number.trim() : ''
      if (fullName.length < 2 || fullName.length > 120) {
        errors['patient.full_name'] = 'patient.full_name must be between 2 and 120 characters.'
      }
      const digits = mobile.replace(/\D/g, '')
      if (!PHONE_ALLOWED_REGEX.test(mobile) || digits.length < 7 || digits.length > 15) {
        errors['patient.mobile_number'] = 'patient.mobile_number must be a valid phone number (7 to 15 digits).'
      }
      let gender: string | null = null
      if (p.gender !== undefined && p.gender !== null) {
        if (typeof p.gender !== 'string' || !GENDERS.has(p.gender)) {
          errors['patient.gender'] = 'patient.gender must be Male, Female, or Other.'
        } else {
          gender = p.gender
        }
      }
      patient = { full_name: fullName, mobile_number: mobile, gender }
    }
  }

  if (!patientId && !patient) {
    errors.patient = 'Provide either patient_id or patient details.'
  }
  if (patientId && patient && raw.patient_id && raw.patient) {
    // Both supplied: patient_id wins in the service; reject ambiguity to avoid
    // silently creating an unused patient row.
    errors.patient = 'Provide either patient_id or patient details, not both.'
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, message: 'Invalid booking data.', errors }
  }

  return {
    ok: true,
    data: {
      session_date_id: (raw.session_date_id as string).trim(),
      booking_type: raw.booking_type as 'walk_in' | 'phone',
      patient_id: patientId,
      patient,
    },
  }
}

export async function GET(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')

  const dateParam = request.nextUrl.searchParams.get('date')
  if (dateParam !== null && !isValidDateText(dateParam)) {
    return jsonError(400, 'date query param must be a valid date (YYYY-MM-DD).')
  }
  const statusParam = request.nextUrl.searchParams.get('status')
  if (statusParam !== null && !isValidClinicBookingStatus(statusParam)) {
    return jsonError(400, 'status query param is not a valid booking status.')
  }

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  const result = await listClinicBookings(supabase, actor.data, clinicId, {
    date: dateParam ?? undefined,
    status: statusParam ?? undefined,
  })
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ bookings: result.data }, 200)
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { clinicId } = await context.params
  if (!isValidUuid(clinicId)) return jsonError(400, 'Invalid clinicId UUID.')

  const supabase = await createClient()
  const actor = await resolveAuthenticatedActor(supabase)
  if (!actor.ok) return jsonError(actor.status, actor.message)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'Invalid JSON body.')
  }

  const parsed = parseCreateBookingInput(body)
  if (!parsed.ok) return jsonError(400, parsed.message, parsed.errors)

  const result = await createClinicBooking(supabase, actor.data, clinicId, parsed.data)
  if (!result.ok) return jsonError(result.status, result.message, result.errors)

  return jsonOk({ booking: result.data }, 201)
}
