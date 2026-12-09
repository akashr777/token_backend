-- =============================================================================
-- Migration: 021_login_first_clinic_registration.sql
-- Purpose:
--   Switch clinic registration from guest submission to login-first:
--   1. submit_clinic_application now REQUIRES an authenticated session.
--      The applicant is always auth.uid() (never a client-supplied ID),
--      doctor accounts are blocked, and the stored admin mobile is derived
--      from the caller's OTP-confirmed auth.users phone — the
--      p_admin_mobile_number parameter is validated but never trusted as
--      the system of record. An already-verified session therefore needs
--      no duplicate OTP step.
--   2. Anon EXECUTE is revoked on the guest-tracking RPCs
--      (submit / status / resubmit). Authenticated callers keep access:
--      status/resubmit authorize via super_admin, applicant_user_id,
--      claimed_by_profile_id, or OTP-confirmed admin-mobile match
--      (resubmit gains the phone-match branch, mirroring status).
--   3. No role promotion or clinic creation happens at submission
--      (unchanged): status starts 'pending'; approve -> OTP claim ->
--      clinic creation + clinic_owner assignment remains in
--      claim_approved_clinic_application (untouched).
--
-- Depends on: 017 (clinic_applications + submit/status/resubmit RPCs),
--             018 (verified-admin RLS helper), 020 (uniform denial,
--             post-claim token revocation, safe resubmit return shape).
-- =============================================================================

BEGIN;

-- 1. Authenticated-only submission with session-derived admin mobile
CREATE OR REPLACE FUNCTION public.submit_clinic_application(
  p_clinic_name text,
  p_phone_number text,
  p_admin_full_name text,
  p_admin_mobile_number text,
  p_clinic_email text DEFAULT NULL,
  p_admin_email text DEFAULT NULL,
  p_clinic_type text DEFAULT NULL,
  p_registration_number text DEFAULT NULL,
  p_address text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_state text DEFAULT NULL,
  p_postal_code text DEFAULT NULL,
  p_opening_time text DEFAULT NULL,
  p_closing_time text DEFAULT NULL,
  p_avg_consultation_minutes integer DEFAULT 12,
  p_walkin_enabled boolean DEFAULT true
)
RETURNS TABLE (
  id uuid,
  clinic_name text,
  status text,
  admin_full_name text,
  admin_mobile_number text,
  submitted_at timestamptz,
  status_token text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_name text := pg_catalog.btrim(COALESCE(p_clinic_name, ''));
  v_phone text := pg_catalog.btrim(COALESCE(p_phone_number, ''));
  v_admin_name text := pg_catalog.btrim(COALESCE(p_admin_full_name, ''));
  v_admin_mobile text := pg_catalog.btrim(COALESCE(p_admin_mobile_number, ''));
  v_admin_digits text;
  v_auth_phone text;
  v_auth_phone_confirmed boolean := false;
  v_caller_role text;
  v_clinic_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_clinic_email, ''))), '');
  v_admin_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_admin_email, ''))), '');
  v_recent_count integer;
  v_raw_token text;
  v_inserted public.clinic_applications;
BEGIN
  -- Login-first: a verified Supabase session is mandatory.
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to submit a clinic application.' USING ERRCODE = '42501';
  END IF;

  SELECT p.role::text
  INTO v_caller_role
  FROM public.profiles p
  WHERE p.id = v_uid;

  IF v_caller_role = 'doctor' THEN
    RAISE EXCEPTION 'Doctor accounts cannot submit clinic owner applications.' USING ERRCODE = '42501';
  END IF;

  SELECT u.phone, (u.phone_confirmed_at IS NOT NULL)
  INTO v_auth_phone, v_auth_phone_confirmed
  FROM auth.users u
  WHERE u.id = v_uid;

  IF NOT COALESCE(v_auth_phone_confirmed, false)
     OR NULLIF(pg_catalog.btrim(COALESCE(v_auth_phone, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Verify your mobile number before submitting a clinic application.' USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Clinic name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  IF v_phone !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(private.normalize_phone_digits(v_phone)) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic phone number.' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.char_length(v_admin_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Admin full name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  IF v_admin_mobile !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(private.normalize_phone_digits(v_admin_mobile)) NOT BETWEEN 10 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid admin mobile number (10 to 15 digits).' USING ERRCODE = '22023';
  END IF;

  -- The system of record for the admin mobile is the caller's verified
  -- auth phone, never the client-supplied parameter.
  v_admin_digits := private.normalize_phone_digits(v_auth_phone);
  IF pg_catalog.char_length(v_admin_digits) = 10 THEN
    v_admin_digits := '91' || v_admin_digits;
  END IF;
  v_admin_mobile := '+' || v_admin_digits;

  IF v_clinic_email IS NOT NULL AND (
    pg_catalog.char_length(v_clinic_email) > 254
    OR v_clinic_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
  ) THEN
    RAISE EXCEPTION 'Enter a valid clinic email address.' USING ERRCODE = '22023';
  END IF;

  IF v_admin_email IS NOT NULL AND (
    pg_catalog.char_length(v_admin_email) > 254
    OR v_admin_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
  ) THEN
    RAISE EXCEPTION 'Enter a valid admin email address.' USING ERRCODE = '22023';
  END IF;

  -- Abuse protection: limit repeated submissions for the same admin mobile per hour
  SELECT pg_catalog.count(*)
  INTO v_recent_count
  FROM public.clinic_applications ca
  WHERE ca.admin_mobile_digits = v_admin_digits
    AND ca.submitted_at > (now() - interval '1 hour');

  IF v_recent_count >= 5 THEN
    RAISE EXCEPTION 'Too many clinic applications submitted for this mobile number recently. Please wait before trying again.'
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.clinic_applications ca
    WHERE ca.admin_mobile_digits = v_admin_digits
      AND pg_catalog.lower(pg_catalog.btrim(ca.clinic_name)) = pg_catalog.lower(v_name)
      AND ca.status = 'pending'
  ) THEN
    RAISE EXCEPTION 'An application for this clinic and admin mobile is already pending review.'
      USING ERRCODE = '23505';
  END IF;

  v_raw_token := pg_catalog.replace(pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text, '-', '');

  INSERT INTO public.clinic_applications (
    clinic_name,
    clinic_type,
    registration_number,
    phone_number,
    clinic_email,
    address,
    city,
    state,
    postal_code,
    opening_time,
    closing_time,
    avg_consultation_minutes,
    walkin_enabled,
    admin_full_name,
    admin_mobile_number,
    admin_mobile_digits,
    admin_email,
    status,
    rejection_reason,
    status_token_hash,
    applicant_user_id
  ) VALUES (
    v_name,
    NULLIF(pg_catalog.btrim(COALESCE(p_clinic_type, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_registration_number, '')), ''),
    v_phone,
    v_clinic_email,
    NULLIF(pg_catalog.btrim(COALESCE(p_address, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_city, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_state, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_postal_code, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_opening_time, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(p_closing_time, '')), ''),
    COALESCE(p_avg_consultation_minutes, 12),
    COALESCE(p_walkin_enabled, true),
    v_admin_name,
    v_admin_mobile,
    v_admin_digits,
    v_admin_email,
    'pending',
    NULL,
    private.hash_status_token(v_raw_token),
    v_uid
  )
  RETURNING * INTO v_inserted;

  RETURN QUERY
  SELECT
    v_inserted.id,
    v_inserted.clinic_name,
    v_inserted.status,
    v_inserted.admin_full_name,
    v_inserted.admin_mobile_number,
    v_inserted.submitted_at,
    v_raw_token;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_clinic_application(
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, boolean
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_clinic_application(
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, boolean
) TO authenticated, service_role;

-- 2. Guest token tracking is no longer reachable anonymously.
--    (Function bodies from 020 are unchanged; authenticated authorization
--    inside them still applies.)
REVOKE ALL ON FUNCTION public.get_clinic_application_status(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_clinic_application_status(uuid, text) TO authenticated, service_role;

-- 3. Resubmit: authenticated applicants (incl. verified-admin-mobile match
--    for legacy guest-submitted rows) or super_admin; anon revoked.
CREATE OR REPLACE FUNCTION public.resubmit_guest_clinic_application(
  p_application_id uuid,
  p_status_token text DEFAULT NULL,
  p_clinic_name text DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_admin_full_name text DEFAULT NULL,
  p_admin_mobile_number text DEFAULT NULL,
  p_clinic_email text DEFAULT NULL,
  p_admin_email text DEFAULT NULL,
  p_address text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_state text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  clinic_name text,
  clinic_type text,
  registration_number text,
  phone_number text,
  clinic_email text,
  address text,
  city text,
  state text,
  postal_code text,
  opening_time text,
  closing_time text,
  avg_consultation_minutes integer,
  walkin_enabled boolean,
  admin_full_name text,
  admin_mobile_number text,
  admin_email text,
  status text,
  rejection_reason text,
  claimed_clinic_id uuid,
  claimed_at timestamptz,
  submitted_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_existing public.clinic_applications;
  v_updated public.clinic_applications;
  v_token_valid boolean := false;
  v_auth_phone text;
  v_auth_phone_confirmed boolean := false;
  v_name text;
  v_phone text;
  v_admin_name text;
  v_admin_mobile text;
  v_admin_digits text;
  v_clinic_email text;
  v_admin_email text;
  v_address text;
  v_city text;
  v_state text;
BEGIN
  IF p_application_id IS NULL THEN
    RAISE EXCEPTION 'application_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT ca.* INTO v_existing
  FROM public.clinic_applications ca
  WHERE ca.id = p_application_id
  FOR UPDATE;

  -- Uniform denial: never reveal whether the application exists.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not authorized to resubmit this clinic application.' USING ERRCODE = '42501';
  END IF;

  IF p_status_token IS NOT NULL AND pg_catalog.btrim(p_status_token) <> '' THEN
    v_token_valid := (
      v_existing.claimed_clinic_id IS NULL
      AND v_existing.status_token_hash = private.hash_status_token(pg_catalog.btrim(p_status_token))
    );
  END IF;

  IF v_uid IS NOT NULL THEN
    SELECT u.phone, (u.phone_confirmed_at IS NOT NULL)
    INTO v_auth_phone, v_auth_phone_confirmed
    FROM auth.users u
    WHERE u.id = v_uid;
  END IF;

  IF NOT v_token_valid AND NOT (
    v_uid IS NOT NULL AND (
      (SELECT private.is_super_admin())
      OR v_existing.applicant_user_id = v_uid
      OR (COALESCE(v_auth_phone_confirmed, false)
          AND private.phone_digits_match(v_auth_phone, v_existing.admin_mobile_number))
    )
  ) THEN
    RAISE EXCEPTION 'Not authorized to resubmit this clinic application.' USING ERRCODE = '42501';
  END IF;

  IF v_existing.status <> 'rejected' THEN
    RAISE EXCEPTION 'Only rejected clinic applications can be resubmitted.' USING ERRCODE = 'P0001';
  END IF;

  v_name := COALESCE(NULLIF(pg_catalog.btrim(p_clinic_name), ''), v_existing.clinic_name);
  IF pg_catalog.char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Clinic name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  v_phone := COALESCE(NULLIF(pg_catalog.btrim(p_phone_number), ''), v_existing.phone_number);
  IF v_phone !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(private.normalize_phone_digits(v_phone)) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic phone number.' USING ERRCODE = '22023';
  END IF;

  v_admin_name := COALESCE(NULLIF(pg_catalog.btrim(p_admin_full_name), ''), v_existing.admin_full_name);
  IF pg_catalog.char_length(v_admin_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Admin full name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  v_admin_mobile := COALESCE(NULLIF(pg_catalog.btrim(p_admin_mobile_number), ''), v_existing.admin_mobile_number);
  IF v_admin_mobile !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(private.normalize_phone_digits(v_admin_mobile)) NOT BETWEEN 10 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid admin mobile number.' USING ERRCODE = '22023';
  END IF;
  v_admin_digits := private.normalize_phone_digits(v_admin_mobile);
  IF pg_catalog.char_length(v_admin_digits) = 10 THEN
    v_admin_digits := '91' || v_admin_digits;
    v_admin_mobile := '+' || v_admin_digits;
  ELSIF pg_catalog.left(v_admin_mobile, 1) <> '+' THEN
    v_admin_mobile := '+' || v_admin_digits;
  END IF;

  v_clinic_email := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(p_clinic_email)), ''), v_existing.clinic_email);
  IF v_clinic_email IS NOT NULL AND (
    pg_catalog.char_length(v_clinic_email) > 254
    OR v_clinic_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
  ) THEN
    RAISE EXCEPTION 'Enter a valid clinic email address.' USING ERRCODE = '22023';
  END IF;

  v_admin_email := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(p_admin_email)), ''), v_existing.admin_email);
  IF v_admin_email IS NOT NULL AND (
    pg_catalog.char_length(v_admin_email) > 254
    OR v_admin_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
  ) THEN
    RAISE EXCEPTION 'Enter a valid admin email address.' USING ERRCODE = '22023';
  END IF;

  v_address := COALESCE(NULLIF(pg_catalog.btrim(p_address), ''), v_existing.address);
  v_city := COALESCE(NULLIF(pg_catalog.btrim(p_city), ''), v_existing.city);
  v_state := COALESCE(NULLIF(pg_catalog.btrim(p_state), ''), v_existing.state);

  UPDATE public.clinic_applications
  SET clinic_name = v_name,
      phone_number = v_phone,
      admin_full_name = v_admin_name,
      admin_mobile_number = v_admin_mobile,
      admin_mobile_digits = v_admin_digits,
      clinic_email = v_clinic_email,
      admin_email = v_admin_email,
      address = v_address,
      city = v_city,
      state = v_state,
      status = 'pending',
      rejection_reason = NULL,
      reviewed_by = NULL,
      reviewed_at = NULL
  WHERE id = p_application_id
  RETURNING * INTO v_updated;

  RETURN QUERY
  SELECT
    v_updated.id,
    v_updated.clinic_name,
    v_updated.clinic_type,
    v_updated.registration_number,
    v_updated.phone_number,
    v_updated.clinic_email,
    v_updated.address,
    v_updated.city,
    v_updated.state,
    v_updated.postal_code,
    v_updated.opening_time,
    v_updated.closing_time,
    v_updated.avg_consultation_minutes,
    v_updated.walkin_enabled,
    v_updated.admin_full_name,
    v_updated.admin_mobile_number,
    v_updated.admin_email,
    v_updated.status,
    v_updated.rejection_reason,
    v_updated.claimed_clinic_id,
    v_updated.claimed_at,
    v_updated.submitted_at,
    v_updated.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) TO authenticated, service_role;

COMMIT;
