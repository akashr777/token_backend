-- =============================================================================
-- Migration: 022_public_guest_bookings.sql
-- Purpose:
--   Enable zero-OTP public token bookings with multi-patient (Myself + Family)
--   support on a single mobile number while keeping strict RLS on patients &
--   bookings:
--   1. bookings.guest_status_token_hash for read-only guest live queue lookup.
--   2. public.book_guest_token(...) atomic SECURITY DEFINER RPC:
--      - Verifies active session_date, doctor_session, active doctor, and
--        approved active non-deleted clinic.
--      - Resolves existing patient by case-insensitive full_name + normalized
--        mobile_number (clinic_id IS NULL) or creates a new patients row.
--      - Enforces active guest booking cap per mobile per session_date_id (5)
--        and prevents duplicate active bookings for the same patient.
--      - Locks queue_states FOR UPDATE, verifies next_token <= token_limit,
--        inserts bookings row, and increments next_token atomically.
--   3. public.get_guest_booking_queue(...) read-only guest queue tracking
--      authorized by status token or matching patient mobile number.
--   4. Auto-link unowned guest patient rows (owner_profile_id IS NULL,
--      clinic_id IS NULL) when a user later signs up or verifies OTP for that
--      phone number.
--
-- Depends on: 001..021 migrations (specifically private.phone_digits_match,
--             private.hash_status_token, clinics.deleted_at, bookings, patients)
-- =============================================================================

BEGIN;

-- 1. Optional SHA-256 token hash on bookings for read-only guest queue tracking
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS guest_status_token_hash text;

CREATE INDEX IF NOT EXISTS idx_patients_guest_mobile_name
  ON public.patients (pg_catalog.lower(pg_catalog.btrim(full_name)), mobile_number)
  WHERE clinic_id IS NULL;

-- 2. Atomic public guest token booking RPC
CREATE OR REPLACE FUNCTION public.book_guest_token(
  p_session_date_id uuid,
  p_patient_name text,
  p_patient_phone text,
  p_patient_gender text,
  p_booking_for text DEFAULT 'self'
)
RETURNS TABLE (
  booking_id uuid,
  token_number integer,
  booked_at timestamptz,
  status_token text,
  patient_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_name text := pg_catalog.btrim(COALESCE(p_patient_name, ''));
  v_raw_phone text := pg_catalog.btrim(COALESCE(p_patient_phone, ''));
  v_phone_digits text;
  v_normalized_phone text;
  v_gender text := pg_catalog.initcap(pg_catalog.btrim(COALESCE(p_patient_gender, '')));
  v_booking_for text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_booking_for, 'self')));

  v_clinic_id uuid;
  v_token_limit integer;
  v_is_enabled boolean;
  v_session_active boolean;
  v_doctor_active boolean;
  v_clinic_active boolean;
  v_clinic_approval text;
  v_clinic_deleted_at timestamptz;

  v_auth_phone text;
  v_auth_confirmed boolean := false;
  v_owner_profile_id uuid := NULL;
  v_patient_id uuid;
  v_active_mobile_bookings integer;
  v_next_token integer;
  v_raw_status_token text;
  v_inserted_booking public.bookings;
BEGIN
  IF p_session_date_id IS NULL THEN
    RAISE EXCEPTION 'session_date_id is required.' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Patient name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  IF v_raw_phone !~ '^[+0-9][0-9[:space:]().-]{6,19}$' THEN
    RAISE EXCEPTION 'Enter a valid patient mobile number.' USING ERRCODE = '22023';
  END IF;

  v_phone_digits := private.normalize_phone_digits(v_raw_phone);
  IF pg_catalog.char_length(v_phone_digits) NOT BETWEEN 10 AND 15 THEN
    RAISE EXCEPTION 'Patient mobile number must be between 10 and 15 digits.' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.char_length(v_phone_digits) = 10 THEN
    v_phone_digits := '91' || v_phone_digits;
  END IF;
  v_normalized_phone := '+' || v_phone_digits;

  IF v_gender NOT IN ('Female', 'Male', 'Other') THEN
    RAISE EXCEPTION 'patient_gender must be Female, Male, or Other.' USING ERRCODE = '22023';
  END IF;

  IF v_booking_for NOT IN ('self', 'other') THEN
    RAISE EXCEPTION 'booking_for must be self or other.' USING ERRCODE = '22023';
  END IF;

  -- Verify session date, session, doctor, and approved active clinic
  SELECT
    c.id,
    sd.token_limit,
    sd.is_enabled,
    ds.is_active,
    d.is_active,
    c.is_active,
    c.approval_status,
    c.deleted_at
  INTO
    v_clinic_id,
    v_token_limit,
    v_is_enabled,
    v_session_active,
    v_doctor_active,
    v_clinic_active,
    v_clinic_approval,
    v_clinic_deleted_at
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found.' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (
    COALESCE(v_is_enabled, false)
    AND COALESCE(v_session_active, false)
    AND COALESCE(v_doctor_active, false)
    AND COALESCE(v_clinic_active, false)
    AND v_clinic_approval = 'approved'
    AND v_clinic_deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'This session is currently unavailable for booking.' USING ERRCODE = 'P0001';
  END IF;

  -- Link to authenticated caller's profile only when their verified phone matches
  IF v_uid IS NOT NULL THEN
    SELECT u.phone, (u.phone_confirmed_at IS NOT NULL)
    INTO v_auth_phone, v_auth_confirmed
    FROM auth.users u
    WHERE u.id = v_uid;

    IF COALESCE(v_auth_confirmed, false)
       AND private.phone_digits_match(v_auth_phone, v_normalized_phone) THEN
      v_owner_profile_id := v_uid;
    END IF;
  END IF;

  -- Serialize queue allocation for this session date before checking capacity/duplicates
  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (p_session_date_id, 0, 1)
  ON CONFLICT (session_date_id) DO NOTHING;

  SELECT qs.next_token
  INTO v_next_token
  FROM public.queue_states qs
  WHERE qs.session_date_id = p_session_date_id
  FOR UPDATE;

  IF v_next_token > v_token_limit THEN
    RAISE EXCEPTION 'Token limit (%) reached for this session date.', v_token_limit
      USING ERRCODE = 'P0001';
  END IF;

  -- Resolve existing patient by case-insensitive full_name + normalized phone (clinic_id IS NULL)
  SELECT p.id
  INTO v_patient_id
  FROM public.patients p
  WHERE p.clinic_id IS NULL
    AND pg_catalog.lower(pg_catalog.btrim(p.full_name)) = pg_catalog.lower(v_name)
    AND private.phone_digits_match(p.mobile_number, v_normalized_phone)
  ORDER BY (p.owner_profile_id IS NOT NULL) DESC, p.created_at ASC
  LIMIT 1;

  IF v_patient_id IS NULL THEN
    INSERT INTO public.patients (
      full_name,
      mobile_number,
      gender,
      owner_profile_id,
      clinic_id
    ) VALUES (
      v_name,
      v_normalized_phone,
      v_gender,
      v_owner_profile_id,
      NULL
    )
    RETURNING id INTO v_patient_id;
  ELSIF v_owner_profile_id IS NOT NULL THEN
    UPDATE public.patients
    SET owner_profile_id = COALESCE(owner_profile_id, v_owner_profile_id)
    WHERE id = v_patient_id
      AND owner_profile_id IS NULL;
  END IF;

  -- Reject duplicate active booking for the exact same patient on the same session date
  IF EXISTS (
    SELECT 1
    FROM public.bookings b
    WHERE b.session_date_id = p_session_date_id
      AND b.patient_id = v_patient_id
      AND b.booking_status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'Patient already has an active booking for this session date'
      USING ERRCODE = '23505';
  END IF;

  -- Cap active guest bookings per mobile per session_date_id to prevent token exhaustion
  -- while supporting Myself + Family/Others bookings under one mobile number.
  SELECT pg_catalog.count(*)
  INTO v_active_mobile_bookings
  FROM public.bookings b
  JOIN public.patients p ON p.id = b.patient_id
  WHERE b.session_date_id = p_session_date_id
    AND b.booking_status <> 'cancelled'
    AND b.booked_by_profile_id IS NULL
    AND p.clinic_id IS NULL
    AND private.phone_digits_match(p.mobile_number, v_normalized_phone);

  IF v_active_mobile_bookings >= 5 THEN
    RAISE EXCEPTION 'Booking limit reached for this mobile number in this session (max 5 active tokens).'
      USING ERRCODE = 'P0001';
  END IF;

  v_raw_status_token := pg_catalog.replace(
    pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text,
    '-',
    ''
  );

  INSERT INTO public.bookings (
    session_date_id,
    patient_id,
    token_number,
    booking_type,
    booking_status,
    booked_by_profile_id,
    guest_status_token_hash
  ) VALUES (
    p_session_date_id,
    v_patient_id,
    v_next_token,
    'online',
    'booked',
    v_owner_profile_id,
    private.hash_status_token(v_raw_status_token)
  )
  RETURNING * INTO v_inserted_booking;

  UPDATE public.queue_states
  SET next_token = v_next_token + 1,
      updated_at = now()
  WHERE session_date_id = p_session_date_id;

  RETURN QUERY
  SELECT
    v_inserted_booking.id,
    v_inserted_booking.token_number,
    v_inserted_booking.booked_at,
    v_raw_status_token,
    v_patient_id;
END;
$$;

REVOKE ALL ON FUNCTION public.book_guest_token(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.book_guest_token(uuid, text, text, text, text) TO anon, authenticated, service_role;

-- 3. Guest live queue lookup RPC (by booking_id + status_token or matching patient phone)
CREATE OR REPLACE FUNCTION public.get_guest_booking_queue(
  p_booking_id uuid,
  p_patient_phone text DEFAULT NULL,
  p_status_token text DEFAULT NULL
)
RETURNS TABLE (
  booking_id uuid,
  patient_name text,
  token_number integer,
  booking_status text,
  booked_at timestamptz,
  session_date_id uuid,
  session_date date,
  session_name text,
  start_time time,
  end_time time,
  doctor_name text,
  doctor_specialization text,
  clinic_id uuid,
  clinic_name text,
  current_token integer,
  next_token integer,
  patients_ahead integer,
  queue_updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_booking public.bookings;
  v_patient public.patients;
  v_token_valid boolean := false;
  v_phone_valid boolean := false;
  v_owner_valid boolean := false;
  v_current_token integer := 0;
  v_next_token integer := 1;
  v_queue_updated_at timestamptz;
  v_patients_ahead integer := 0;
BEGIN
  IF p_booking_id IS NULL THEN
    RAISE EXCEPTION 'booking_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT b.*
  INTO v_booking
  FROM public.bookings b
  WHERE b.id = p_booking_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not authorized to view this booking.' USING ERRCODE = '42501';
  END IF;

  SELECT p.*
  INTO v_patient
  FROM public.patients p
  WHERE p.id = v_booking.patient_id;

  IF p_status_token IS NOT NULL AND pg_catalog.btrim(p_status_token) <> '' THEN
    v_token_valid := (
      v_booking.guest_status_token_hash IS NOT NULL
      AND v_booking.guest_status_token_hash = private.hash_status_token(pg_catalog.btrim(p_status_token))
    );
  END IF;

  IF p_patient_phone IS NOT NULL AND pg_catalog.btrim(p_patient_phone) <> '' THEN
    v_phone_valid := private.phone_digits_match(v_patient.mobile_number, p_patient_phone);
  END IF;

  IF v_uid IS NOT NULL THEN
    v_owner_valid := (
      v_patient.owner_profile_id = v_uid
      OR v_booking.booked_by_profile_id = v_uid
      OR (SELECT private.is_super_admin())
    );
  END IF;

  IF NOT (v_token_valid OR v_phone_valid OR v_owner_valid) THEN
    RAISE EXCEPTION 'Not authorized to view this booking.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(qs.current_token, 0), COALESCE(qs.next_token, 1), qs.updated_at
  INTO v_current_token, v_next_token, v_queue_updated_at
  FROM public.queue_states qs
  WHERE qs.session_date_id = v_booking.session_date_id;

  SELECT pg_catalog.count(*)::integer
  INTO v_patients_ahead
  FROM public.bookings b2
  WHERE b2.session_date_id = v_booking.session_date_id
    AND b2.token_number < v_booking.token_number
    AND b2.booking_status IN ('booked', 'waiting', 'consulting');

  RETURN QUERY
  SELECT
    v_booking.id,
    v_patient.full_name,
    v_booking.token_number,
    v_booking.booking_status,
    v_booking.booked_at,
    sd.id,
    sd.session_date,
    ds.session_name,
    ds.start_time,
    ds.end_time,
    d.full_name,
    d.specialization,
    c.id,
    c.clinic_name,
    COALESCE(v_current_token, 0),
    COALESCE(v_next_token, 1),
    COALESCE(v_patients_ahead, 0),
    v_queue_updated_at
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE sd.id = v_booking.session_date_id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_guest_booking_queue(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_guest_booking_queue(uuid, text, text) TO anon, authenticated, service_role;

-- 4. Automatically link unowned guest patients when a user signs up or verifies mobile OTP
CREATE OR REPLACE FUNCTION private.link_guest_patients_for_verified_user(
  p_user_id uuid,
  p_verified_phone text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_user_id IS NULL OR NULLIF(pg_catalog.btrim(COALESCE(p_verified_phone, '')), '') IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.patients
  SET owner_profile_id = p_user_id
  WHERE owner_profile_id IS NULL
    AND clinic_id IS NULL
    AND private.phone_digits_match(mobile_number, p_verified_phone);
END;
$$;

CREATE OR REPLACE FUNCTION private.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_full_name text;
  v_mobile text;
  v_app_role text;
BEGIN
  v_mobile := NULLIF(trim(COALESCE(NEW.phone, '')), '');

  v_full_name := COALESCE(
    NULLIF(trim(NEW.raw_user_meta_data ->> 'full_name'), ''),
    v_mobile,
    NULLIF(trim(NEW.email), ''),
    'User'
  );

  v_app_role := NEW.raw_app_meta_data ->> 'role';
  IF v_app_role IS NULL OR v_app_role NOT IN ('user', 'clinic_owner', 'doctor', 'super_admin') THEN
    v_app_role := 'user';
  END IF;

  INSERT INTO public.profiles (id, full_name, mobile_number, role)
  VALUES (NEW.id, v_full_name, v_mobile, v_app_role)
  ON CONFLICT (id) DO NOTHING;

  IF NEW.phone_confirmed_at IS NOT NULL AND v_mobile IS NOT NULL THEN
    PERFORM private.link_guest_patients_for_verified_user(NEW.id, v_mobile);
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.sync_verified_phone_to_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_mobile text;
BEGIN
  IF NEW.phone_confirmed_at IS NOT NULL
     AND (NEW.phone IS DISTINCT FROM OLD.phone OR OLD.phone_confirmed_at IS NULL) THEN
    v_mobile := NULLIF(trim(COALESCE(NEW.phone, '')), '');
    IF v_mobile IS NOT NULL THEN
      UPDATE public.profiles
      SET mobile_number = v_mobile
      WHERE id = NEW.id
        AND mobile_number IS DISTINCT FROM v_mobile;

      PERFORM private.link_guest_patients_for_verified_user(NEW.id, v_mobile);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMIT;
