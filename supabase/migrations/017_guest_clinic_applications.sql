-- =============================================================================
-- Migration: 017_guest_clinic_applications.sql
-- Purpose:
--   Implement secure guest clinic application submission without upfront
--   login or OTP verification:
--   1. Separate public.clinic_applications table (status default 'pending').
--   2. Strict RLS: no anonymous SELECT or direct INSERT/UPDATE; super_admin
--      and matching verified applicants can view/manage as permitted.
--   3. SECURITY DEFINER submission RPC (public.submit_clinic_application) with
--      field validation, duplicate pending guard, and status_token_hash for
--      private status tracking.
--   4. Super Admin review RPCs (approve_clinic_application_request and
--      reject_clinic_application_request) + applicant resubmission RPC.
--   5. Post-approval OTP claim RPC (claim_approved_clinic_application) that
--      verifies OTP phone ownership on auth.users, atomically creates the
--      public.clinics row (is_active = true, approval_status = 'approved',
--      admin_otp_verified = true), and assigns `clinic_owner` role.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.clinic_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_name text NOT NULL,
  clinic_type text,
  registration_number text,
  phone_number text NOT NULL,
  clinic_email text,
  address text,
  city text,
  state text,
  postal_code text,
  opening_time text,
  closing_time text,
  avg_consultation_minutes integer NOT NULL DEFAULT 12,
  walkin_enabled boolean NOT NULL DEFAULT true,
  admin_full_name text NOT NULL,
  admin_mobile_number text NOT NULL,
  admin_mobile_digits text NOT NULL,
  admin_email text,
  status text NOT NULL DEFAULT 'pending',
  rejection_reason text,
  status_token_hash text NOT NULL,
  applicant_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  claimed_clinic_id uuid REFERENCES public.clinics(id) ON DELETE SET NULL,
  claimed_by_profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  claimed_at timestamptz,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT clinic_applications_status_check
    CHECK (status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT clinic_applications_avg_consult_check
    CHECK (avg_consultation_minutes BETWEEN 5 AND 120)
);

CREATE INDEX IF NOT EXISTS idx_clinic_applications_status_submitted
  ON public.clinic_applications (status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_clinic_applications_mobile_digits
  ON public.clinic_applications (admin_mobile_digits, submitted_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_clinic_applications_pending_unique
  ON public.clinic_applications (admin_mobile_digits, pg_catalog.lower(pg_catalog.btrim(clinic_name)))
  WHERE status = 'pending';

CREATE OR REPLACE FUNCTION private.set_clinic_applications_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinic_applications_updated_at ON public.clinic_applications;
CREATE TRIGGER trg_clinic_applications_updated_at
  BEFORE UPDATE ON public.clinic_applications
  FOR EACH ROW
  EXECUTE FUNCTION private.set_clinic_applications_updated_at();

ALTER TABLE public.clinic_applications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.clinic_applications FROM PUBLIC, anon;
GRANT SELECT ON public.clinic_applications TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.clinic_applications TO service_role;

DROP POLICY IF EXISTS "Clinic applications: super admin or matching user can select" ON public.clinic_applications;
CREATE POLICY "Clinic applications: super admin or matching user can select"
  ON public.clinic_applications FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR applicant_user_id = (SELECT auth.uid())
    OR claimed_by_profile_id = (SELECT auth.uid())
  );

-- Helper to normalize numeric phone digits for comparison
CREATE OR REPLACE FUNCTION private.normalize_phone_digits(p_phone text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g');
$$;

CREATE OR REPLACE FUNCTION private.phone_digits_match(p_left text, p_right text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_left text := private.normalize_phone_digits(p_left);
  v_right text := private.normalize_phone_digits(p_right);
BEGIN
  IF v_left = '' OR v_right = '' THEN
    RETURN false;
  END IF;

  RETURN (
    v_left = v_right
    OR (pg_catalog.char_length(v_left) = 10 AND v_right = '91' || v_left)
    OR (pg_catalog.char_length(v_right) = 10 AND v_left = '91' || v_right)
  );
END;
$$;

-- Helper: returns boolean for whether raw status token matches stored SHA-256 hash
CREATE OR REPLACE FUNCTION private.hash_status_token(p_token text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(COALESCE(p_token, ''), 'UTF8')),
    'hex'
  );
$$;

-- 1. Public guest application submission RPC (callable by anon and authenticated)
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

  v_admin_digits := private.normalize_phone_digits(v_admin_mobile);
  IF pg_catalog.char_length(v_admin_digits) = 10 THEN
    v_admin_digits := '91' || v_admin_digits;
    v_admin_mobile := '+' || v_admin_digits;
  ELSIF pg_catalog.left(v_admin_mobile, 1) <> '+' THEN
    v_admin_mobile := '+' || v_admin_digits;
  END IF;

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
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_clinic_application(
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, boolean
) TO anon, authenticated, service_role;

-- 2. Scoped application status lookup (token-protected for guests, or authenticated owner/admin)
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

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic application not found.' USING ERRCODE = 'P0002';
  END IF;

  IF p_status_token IS NOT NULL AND pg_catalog.btrim(p_status_token) <> '' THEN
    v_token_valid := (v_app.status_token_hash = private.hash_status_token(pg_catalog.btrim(p_status_token)));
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
    RAISE EXCEPTION 'A valid application tracking token or authorized session is required.'
      USING ERRCODE = '42501';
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

-- 3. Super Admin approve/reject RPCs for guest clinic_applications
CREATE OR REPLACE FUNCTION public.approve_clinic_application_request(p_application_id uuid)
RETURNS public.clinic_applications
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_updated public.clinic_applications;
BEGIN
  IF NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can approve clinic applications.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.clinic_applications
  SET status = 'approved',
      rejection_reason = NULL,
      reviewed_by = v_uid,
      reviewed_at = now()
  WHERE id = p_application_id
    AND status = 'pending'
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic application not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_updated;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_clinic_application_request(
  p_application_id uuid,
  p_rejection_reason text DEFAULT NULL
)
RETURNS public.clinic_applications
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_updated public.clinic_applications;
BEGIN
  IF NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can reject clinic applications.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.clinic_applications
  SET status = 'rejected',
      rejection_reason = NULLIF(pg_catalog.btrim(COALESCE(p_rejection_reason, '')), ''),
      reviewed_by = v_uid,
      reviewed_at = now()
  WHERE id = p_application_id
    AND status = 'pending'
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic application not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.approve_clinic_application_request(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reject_clinic_application_request(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_clinic_application_request(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reject_clinic_application_request(uuid, text) TO authenticated, service_role;

-- 4. Applicant resubmission RPC for rejected guest applications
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
RETURNS public.clinic_applications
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

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic application not found.' USING ERRCODE = 'P0002';
  END IF;

  IF p_status_token IS NOT NULL AND pg_catalog.btrim(p_status_token) <> '' THEN
    v_token_valid := (v_existing.status_token_hash = private.hash_status_token(pg_catalog.btrim(p_status_token)));
  END IF;

  IF NOT v_token_valid AND NOT (
    v_uid IS NOT NULL AND (
      (SELECT private.is_super_admin())
      OR v_existing.applicant_user_id = v_uid
    )
  ) THEN
    RAISE EXCEPTION 'A valid application tracking token is required to resubmit.' USING ERRCODE = '42501';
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

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resubmit_guest_clinic_application(
  uuid, text, text, text, text, text, text, text, text, text, text
) TO anon, authenticated, service_role;

-- 5. Post-approval OTP verification claim RPC:
--    After Super Admin approves the application and the admin verifies mobile OTP
--    (authenticated session matching admin_mobile_digits), atomically:
--      - Promotes profile role user -> clinic_owner
--      - Creates public.clinics row (approval_status='approved', is_active=true, admin_otp_verified=true)
--      - Links claimed_clinic_id & claimed_by_profile_id on public.clinic_applications
CREATE OR REPLACE FUNCTION public.claim_approved_clinic_application(
  p_application_id uuid
)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_app public.clinic_applications;
  v_clinic public.clinics;
  v_auth_phone text;
  v_phone_confirmed_at timestamptz;
  v_role text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'OTP sign-in is required to claim and activate this clinic.' USING ERRCODE = '42501';
  END IF;

  IF p_application_id IS NULL THEN
    RAISE EXCEPTION 'application_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT ca.* INTO v_app
  FROM public.clinic_applications ca
  WHERE ca.id = p_application_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic application not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_app.status <> 'approved' THEN
    RAISE EXCEPTION 'Clinic application must be approved by a Super Admin before OTP activation.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_app.claimed_clinic_id IS NOT NULL THEN
    IF v_app.claimed_by_profile_id = v_uid OR (SELECT private.is_super_admin()) THEN
      SELECT c.* INTO v_clinic FROM public.clinics c WHERE c.id = v_app.claimed_clinic_id;
      RETURN v_clinic;
    END IF;
    RAISE EXCEPTION 'This clinic application has already been activated.' USING ERRCODE = 'P0001';
  END IF;

  SELECT u.phone, u.phone_confirmed_at
  INTO v_auth_phone, v_phone_confirmed_at
  FROM auth.users u
  WHERE u.id = v_uid;

  IF v_phone_confirmed_at IS NULL OR NOT private.phone_digits_match(v_auth_phone, v_app.admin_mobile_number) THEN
    RAISE EXCEPTION 'Verify OTP using the registered admin mobile number (%) before activating this clinic.',
      v_app.admin_mobile_number
      USING ERRCODE = '42501';
  END IF;

  SELECT p.role::text
  INTO v_role
  FROM public.profiles p
  WHERE p.id = v_uid
  FOR UPDATE;

  IF v_role = 'doctor' THEN
    RAISE EXCEPTION 'Doctor accounts cannot be promoted to clinic_owner.' USING ERRCODE = '42501';
  END IF;

  IF v_role = 'user' THEN
    UPDATE public.profiles
    SET role = 'clinic_owner',
        full_name = CASE
          WHEN NULLIF(pg_catalog.btrim(full_name), '') IS NULL
               OR full_name = v_auth_phone
            THEN COALESCE(NULLIF(v_app.admin_full_name, ''), full_name)
          ELSE full_name
        END
    WHERE id = v_uid
      AND role = 'user';
  END IF;

  INSERT INTO public.clinics (
    clinic_name,
    owner_id,
    phone_number,
    admin_mobile_number,
    email,
    address,
    city,
    state,
    is_active,
    approval_status,
    rejection_reason,
    admin_otp_verified,
    otp_verified_at
  ) VALUES (
    v_app.clinic_name,
    v_uid,
    v_app.phone_number,
    v_app.admin_mobile_number,
    COALESCE(v_app.clinic_email, v_app.admin_email),
    v_app.address,
    v_app.city,
    v_app.state,
    true,
    'approved',
    NULL,
    true,
    now()
  )
  RETURNING * INTO v_clinic;

  UPDATE public.clinic_applications
  SET claimed_clinic_id = v_clinic.id,
      claimed_by_profile_id = v_uid,
      claimed_at = now()
  WHERE id = v_app.id;

  RETURN v_clinic;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_approved_clinic_application(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_approved_clinic_application(uuid) TO authenticated, service_role;

COMMIT;
