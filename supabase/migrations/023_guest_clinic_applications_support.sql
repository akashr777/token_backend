-- =============================================================================
-- Migration: 023_guest_clinic_applications_support.sql
-- Purpose:
--   Allow both unauthenticated guests and authenticated users to submit
--   clinic applications into public.clinic_applications (status = 'pending'):
--   1. If authenticated (auth.uid() IS NOT NULL):
--      - Blocks doctor accounts (42501).
--      - Requires OTP-confirmed auth.users.phone and locks admin_mobile_number
--        to the session's verified phone number.
--      - Sets applicant_user_id = auth.uid().
--   2. If unauthenticated guest (auth.uid() IS NULL):
--      - Accepts and normalizes p_admin_mobile_number to E.164 (+...).
--      - Sets applicant_user_id = NULL, status = 'pending'.
--   3. Enforces per-mobile abuse limits, prevents duplicate pending/approved
--      applications or active clinics on the same admin mobile number (23505),
--      never inserts into public.clinics, and never promotes profiles.role.
--   4. Restores anon EXECUTE on get_clinic_application_status and
--      resubmit_guest_clinic_application so guests can check status and
--      resubmit rejected applications with x-application-token while post-claim
--      token revocation (020) and OTP-matched activation (017) stay enforced.
-- =============================================================================

BEGIN;

-- Prevent concurrent duplicate pending applications for the same admin mobile
CREATE UNIQUE INDEX IF NOT EXISTS idx_clinic_applications_pending_mobile_unique
  ON public.clinic_applications (admin_mobile_digits)
  WHERE status = 'pending';

-- 1. Hybrid guest + authenticated clinic application submission RPC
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
  v_applicant_user_id uuid := NULL;
  v_clinic_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_clinic_email, ''))), '');
  v_admin_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_admin_email, ''))), '');
  v_recent_count integer;
  v_raw_token text;
  v_inserted public.clinic_applications;
BEGIN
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

  IF v_uid IS NOT NULL THEN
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

    -- Logged-in accounts have their admin mobile locked to their verified auth phone.
    v_admin_digits := private.normalize_phone_digits(v_auth_phone);
    v_applicant_user_id := v_uid;
  ELSE
    -- Guest submission uses validated payload admin_mobile_number normalized to E.164.
    v_admin_digits := private.normalize_phone_digits(v_admin_mobile);
    v_applicant_user_id := NULL;
  END IF;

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

  IF COALESCE(p_avg_consultation_minutes, 12) NOT BETWEEN 5 AND 120 THEN
    RAISE EXCEPTION 'Average consultation minutes must be between 5 and 120.' USING ERRCODE = '22023';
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

  -- Prevent duplicate registration if an active clinic already exists for this admin mobile
  IF EXISTS (
    SELECT 1
    FROM public.clinics c
    WHERE c.is_active = true
      AND private.phone_digits_match(c.admin_mobile_number, v_admin_mobile)
  ) THEN
    RAISE EXCEPTION 'An active clinic already exists for this admin mobile number. Please sign in with OTP on this number.'
      USING ERRCODE = '23505';
  END IF;

  -- Prevent duplicate pending applications for the same admin mobile number
  IF EXISTS (
    SELECT 1
    FROM public.clinic_applications ca
    WHERE ca.admin_mobile_digits = v_admin_digits
      AND ca.status = 'pending'
  ) THEN
    RAISE EXCEPTION 'A clinic application for this admin mobile number is already pending Super Admin review.'
      USING ERRCODE = '23505';
  END IF;

  -- Prevent duplicate submission when an approved application is awaiting first-time OTP activation
  IF EXISTS (
    SELECT 1
    FROM public.clinic_applications ca
    WHERE ca.admin_mobile_digits = v_admin_digits
      AND ca.status = 'approved'
      AND ca.claimed_clinic_id IS NULL
  ) THEN
    RAISE EXCEPTION 'A clinic application for this admin mobile number is already approved and waiting for OTP activation.'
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
    v_applicant_user_id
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
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_clinic_application(
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, boolean
) TO anon, authenticated, service_role;

-- 2. Re-enable guest status & resubmit RPC access via x-application-token
--    (functions enforce hash verification while unclaimed OR authenticated session match).
REVOKE ALL ON FUNCTION public.get_clinic_application_status(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_clinic_application_status(uuid, text) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) TO anon, authenticated, service_role;

COMMIT;
