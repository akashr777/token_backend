-- =============================================================================
-- Migration: 020_clinic_status_access_hardening.sql
-- Purpose:
--   Harden guest clinic-application status access (/clinic-status):
--   1. Uniform denial errors: a missing application and an unauthorized
--      caller now raise the identical exception, removing the existence
--      oracle that previously distinguished P0002 ("not found") from
--      42501 ("not authorized") when probing application IDs.
--   2. Tracking-token lifetime bound: the bearer tracking token is only
--      honored while the application is unclaimed. Once the OTP claim
--      creates the clinic (claimed_clinic_id IS NOT NULL), the token is
--      effectively revoked; the authenticated owner/super-admin and
--      verified-admin-mobile paths are unaffected.
--   3. resubmit_guest_clinic_application no longer returns the full row
--      (which included status_token_hash) to anon/authenticated callers.
--      It now returns a safe column TABLE with no hash material.
--
-- Preserved:
--   - Hash-only token storage (private.hash_status_token, SHA-256).
--   - Authenticated paths: super_admin, applicant_user_id,
--     claimed_by_profile_id, or phone_confirmed_at + phone digits match.
--   - OTP claim workflow (claim_approved_clinic_application untouched).
--   - All RLS policies and grants from 017/018.
-- =============================================================================

BEGIN;

-- 1. Status lookup: uniform denial + token revoked after claim
CREATE OR REPLACE FUNCTION public.get_clinic_application_status(
  p_application_id uuid,
  p_status_token text DEFAULT NULL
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
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_app public.clinic_applications;
  v_token_valid boolean := false;
  v_auth_phone text;
  v_auth_phone_confirmed boolean := false;
BEGIN
  IF p_application_id IS NULL THEN
    RAISE EXCEPTION 'application_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT ca.* INTO v_app
  FROM public.clinic_applications ca
  WHERE ca.id = p_application_id;

  -- Uniform denial: never reveal whether the application exists.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Not authorized to view this clinic application.' USING ERRCODE = '42501';
  END IF;

  -- The bearer token is honored only until the application is claimed.
  IF p_status_token IS NOT NULL AND pg_catalog.btrim(p_status_token) <> '' THEN
    v_token_valid := (
      v_app.claimed_clinic_id IS NULL
      AND v_app.status_token_hash = private.hash_status_token(pg_catalog.btrim(p_status_token))
    );
  END IF;

  IF NOT v_token_valid AND v_uid IS NOT NULL THEN
    SELECT u.phone, (u.phone_confirmed_at IS NOT NULL)
    INTO v_auth_phone, v_auth_phone_confirmed
    FROM auth.users u
    WHERE u.id = v_uid;

    IF NOT (
      (SELECT private.is_super_admin())
      OR v_app.applicant_user_id = v_uid
      OR v_app.claimed_by_profile_id = v_uid
      OR (v_auth_phone_confirmed AND private.phone_digits_match(v_auth_phone, v_app.admin_mobile_number))
    ) THEN
      RAISE EXCEPTION 'Not authorized to view this clinic application.' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT v_token_valid THEN
    RAISE EXCEPTION 'Not authorized to view this clinic application.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    v_app.id,
    v_app.clinic_name,
    v_app.clinic_type,
    v_app.registration_number,
    v_app.phone_number,
    v_app.clinic_email,
    v_app.address,
    v_app.city,
    v_app.state,
    v_app.postal_code,
    v_app.opening_time,
    v_app.closing_time,
    v_app.avg_consultation_minutes,
    v_app.walkin_enabled,
    v_app.admin_full_name,
    v_app.admin_mobile_number,
    v_app.admin_email,
    v_app.status,
    v_app.rejection_reason,
    v_app.claimed_clinic_id,
    v_app.claimed_at,
    v_app.submitted_at,
    v_app.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.get_clinic_application_status(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_clinic_application_status(uuid, text) TO anon, authenticated, service_role;

-- 2. Resubmit: safe return shape (no status_token_hash), uniform denial,
--    token honored only while unclaimed.
DROP FUNCTION IF EXISTS public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
);

CREATE FUNCTION public.resubmit_guest_clinic_application(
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

  IF NOT v_token_valid AND NOT (
    v_uid IS NOT NULL AND (
      (SELECT private.is_super_admin())
      OR v_existing.applicant_user_id = v_uid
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
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) TO anon, authenticated, service_role;

COMMIT;
