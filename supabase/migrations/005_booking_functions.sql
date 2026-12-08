-- =============================================================================
-- Migration: 005_booking_functions.sql
-- Purpose:
--   1. public.book_token(session_date_id, patient_id, booking_type):
--      - Enforces mobile OTP verification (auth.users.phone_confirmed_at IS NOT NULL)
--        for online patient bookings.
--      - Enforces family patient ownership for online bookings, or clinic
--        owner / receptionist (can_create_bookings = true) permission for
--        walk_in / phone bookings.
--      - Locks queue_states row FOR UPDATE to atomically assign the next
--        sequential token_number within session_dates.token_limit.
--   2. public.cancel_booking(booking_id):
--      - Safely cancels an active booking by the patient owner or authorized
--        clinic team member.
--
-- Depends on: 001_schema_updates.sql, 002_clinic_staff.sql,
--             003_auth_triggers.sql, 004_security_policies.sql
-- =============================================================================

BEGIN;

-- 1. Atomic token booking RPC
CREATE OR REPLACE FUNCTION public.book_token(
  p_session_date_id uuid,
  p_patient_id uuid,
  p_booking_type text DEFAULT 'online'
)
RETURNS public.bookings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_phone_verified boolean;
  v_clinic_id uuid;
  v_token_limit integer;
  v_is_enabled boolean;
  v_session_active boolean;
  v_doctor_active boolean;
  v_clinic_active boolean;
  v_patient_owner uuid;
  v_patient_clinic uuid;
  v_next_token integer;
  v_booking public.bookings;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_booking_type NOT IN ('online', 'walk_in', 'phone') THEN
    RAISE EXCEPTION 'Invalid booking_type: %', p_booking_type USING ERRCODE = '22023';
  END IF;

  -- Verify session date, session, doctor, and clinic exist and are active
  SELECT
    c.id,
    sd.token_limit,
    sd.is_enabled,
    ds.is_active,
    d.is_active,
    c.is_active
  INTO
    v_clinic_id,
    v_token_limit,
    v_is_enabled,
    v_session_active,
    v_doctor_active,
    v_clinic_active
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (COALESCE(v_is_enabled, false) AND COALESCE(v_session_active, false) AND COALESCE(v_doctor_active, false) AND COALESCE(v_clinic_active, false)) THEN
    RAISE EXCEPTION 'This session is currently unavailable for booking' USING ERRCODE = 'P0001';
  END IF;

  -- Fetch target patient record
  SELECT p.owner_profile_id, p.clinic_id
  INTO v_patient_owner, v_patient_clinic
  FROM public.patients p
  WHERE p.id = p_patient_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Patient profile not found' USING ERRCODE = 'P0002';
  END IF;

  -- Authorize caller based on booking_type
  IF p_booking_type = 'online' THEN
    -- Decision #2: patient must have OTP-verified mobile number before booking
    SELECT (u.phone IS NOT NULL AND u.phone_confirmed_at IS NOT NULL)
    INTO v_phone_verified
    FROM auth.users u
    WHERE u.id = v_uid;

    IF NOT COALESCE(v_phone_verified, false) THEN
      RAISE EXCEPTION 'Mobile number must be verified via OTP before booking online'
        USING ERRCODE = '42501';
    END IF;

    -- Decision #3: caller can book for their own or managed family patient profiles
    IF v_patient_owner IS DISTINCT FROM v_uid AND NOT private.is_super_admin() THEN
      RAISE EXCEPTION 'Not authorized to book for this patient profile'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    -- walk_in or phone booking: must be super_admin, clinic owner, or active receptionist
    IF NOT (
      private.is_super_admin()
      OR private.is_clinic_owner(v_clinic_id)
      OR private.is_clinic_staff(v_clinic_id, true, false)
    ) THEN
      RAISE EXCEPTION 'Not authorized to create % bookings for this clinic', p_booking_type
        USING ERRCODE = '42501';
    END IF;

    -- Prevent cross-clinic patient IDOR: walk-in patient must belong to this clinic,
    -- have previously booked at this clinic, or be owned by the booking staff member.
    IF v_patient_clinic IS DISTINCT FROM v_clinic_id
       AND v_patient_owner IS DISTINCT FROM v_uid
       AND NOT private.is_super_admin()
       AND NOT EXISTS (
         SELECT 1
         FROM public.bookings b2
         JOIN public.session_dates sd2 ON sd2.id = b2.session_date_id
         JOIN public.doctor_sessions ds2 ON ds2.id = sd2.session_id
         JOIN public.doctors d2 ON d2.id = ds2.doctor_id
         WHERE b2.patient_id = p_patient_id
           AND d2.clinic_id = v_clinic_id
       ) THEN
      RAISE EXCEPTION 'Patient profile does not belong to this clinic'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Ensure queue_states row exists, then lock it to serialize token allocation
  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (p_session_date_id, 0, 1)
  ON CONFLICT (session_date_id) DO NOTHING;

  SELECT qs.next_token
  INTO v_next_token
  FROM public.queue_states qs
  WHERE qs.session_date_id = p_session_date_id
  FOR UPDATE;

  IF v_next_token > v_token_limit THEN
    RAISE EXCEPTION 'Token limit (%) reached for this session date', v_token_limit
      USING ERRCODE = 'P0001';
  END IF;

  -- Prevent duplicate active booking for the same patient on the same session date
  IF EXISTS (
    SELECT 1
    FROM public.bookings b
    WHERE b.session_date_id = p_session_date_id
      AND b.patient_id = p_patient_id
      AND b.booking_status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'Patient already has an active booking for this session date'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.bookings (
    session_date_id,
    patient_id,
    token_number,
    booking_type,
    booking_status,
    booked_by_profile_id
  )
  VALUES (
    p_session_date_id,
    p_patient_id,
    v_next_token,
    p_booking_type,
    'booked',
    v_uid
  )
  RETURNING * INTO v_booking;

  UPDATE public.queue_states
  SET next_token = v_next_token + 1,
      updated_at = now()
  WHERE session_date_id = p_session_date_id;

  RETURN v_booking;
END;
$$;

-- 2. Booking cancellation RPC
CREATE OR REPLACE FUNCTION public.cancel_booking(p_booking_id uuid)
RETURNS public.bookings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_booking public.bookings;
  v_clinic_id uuid;
  v_doctor_id uuid;
  v_patient_owner uuid;
  v_is_clinic_actor boolean;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT b.*
  INTO v_booking
  FROM public.bookings b
  WHERE b.id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT p.owner_profile_id
  INTO v_patient_owner
  FROM public.patients p
  WHERE p.id = v_booking.patient_id;

  SELECT d.clinic_id, d.id
  INTO v_clinic_id, v_doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = v_booking.session_date_id;

  v_is_clinic_actor :=
    private.is_super_admin()
    OR private.is_clinic_owner(v_clinic_id)
    OR private.is_clinic_staff(v_clinic_id, true, false)
    OR private.is_clinic_staff(v_clinic_id, false, true)
    OR private.is_doctor_self(v_doctor_id, true);

  IF NOT v_is_clinic_actor AND v_patient_owner IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Not authorized to cancel this booking' USING ERRCODE = '42501';
  END IF;

  IF v_booking.booking_status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Cannot cancel a booking with status "%"', v_booking.booking_status
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT v_is_clinic_actor AND v_booking.booking_status NOT IN ('booked', 'waiting') THEN
    RAISE EXCEPTION 'Patients can only cancel booked or waiting tokens'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.bookings
  SET booking_status = 'cancelled'
  WHERE id = p_booking_id
  RETURNING * INTO v_booking;

  RETURN v_booking;
END;
$$;

REVOKE ALL ON FUNCTION public.book_token(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.book_token(uuid, uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.cancel_booking(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_booking(uuid) TO authenticated, service_role;

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP FUNCTION IF EXISTS public.cancel_booking(uuid);
--   DROP FUNCTION IF EXISTS public.book_token(uuid, uuid, text);
-- =============================================================================
