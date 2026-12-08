-- =============================================================================
-- Migration: 016_post_approval_otp_activation.sql
-- Purpose:
--   Update clinic onboarding so that:
--   1. Clinic application submission does NOT require phone OTP verification
--      and does NOT promote the applicant (`role = 'user'`) to `clinic_owner`.
--   2. Applications start with approval_status = 'pending', is_active = false,
--      admin_otp_verified = false, storing admin_mobile_number.
--   3. Super Admin approval sets approval_status = 'approved' while keeping
--      is_active = false until the registered clinic admin mobile completes
--      OTP verification.
--   4. Public RPC complete_clinic_otp_activation(p_clinic_id) runs AFTER
--      Super Admin approval and Supabase mobile OTP confirmation of the
--      registered admin mobile number, atomically assigning `clinic_owner`
--      role and activating the clinic (`is_active = true`,
--      `admin_otp_verified = true`, `otp_verified_at = now()`).
-- =============================================================================

BEGIN;

-- 1. Track admin mobile verification status on clinics
ALTER TABLE public.clinics
  ADD COLUMN IF NOT EXISTS admin_mobile_number text,
  ADD COLUMN IF NOT EXISTS admin_otp_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS otp_verified_at timestamptz;

UPDATE public.clinics
SET admin_mobile_number = COALESCE(NULLIF(pg_catalog.btrim(admin_mobile_number), ''), phone_number),
    admin_otp_verified = CASE
      WHEN approval_status = 'approved' AND is_active = true THEN true
      ELSE false
    END,
    otp_verified_at = CASE
      WHEN approval_status = 'approved' AND is_active = true THEN COALESCE(otp_verified_at, now())
      ELSE NULL
    END
WHERE admin_mobile_number IS NULL;

-- 2. Extend protected column guard so clinic owners cannot forge OTP activation
--    or swap admin_mobile_number after Super Admin approval
CREATE OR REPLACE FUNCTION private.clinic_approval_fields_unchanged(
  p_clinic_id uuid,
  p_approval_status text,
  p_is_active boolean,
  p_rejection_reason text,
  p_admin_otp_verified boolean,
  p_otp_verified_at timestamptz,
  p_admin_mobile_number text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clinics c
    WHERE c.id = p_clinic_id
      AND c.approval_status = p_approval_status
      AND c.is_active = p_is_active
      AND c.rejection_reason IS NOT DISTINCT FROM p_rejection_reason
      AND c.admin_otp_verified = p_admin_otp_verified
      AND c.otp_verified_at IS NOT DISTINCT FROM p_otp_verified_at
      AND (
        c.approval_status <> 'approved'
        OR c.admin_mobile_number IS NOT DISTINCT FROM p_admin_mobile_number
      )
  );
$$;

REVOKE ALL ON FUNCTION private.clinic_approval_fields_unchanged(uuid, text, boolean, text, boolean, timestamptz, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.clinic_approval_fields_unchanged(uuid, text, boolean, text, boolean, timestamptz, text)
  TO authenticated, service_role;

DROP POLICY IF EXISTS "Clinics: clinic owners and super admin can create" ON public.clinics;
CREATE POLICY "Clinics: clinic owners and super admin can create"
  ON public.clinics FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      owner_id = (SELECT auth.uid())
      AND approval_status = 'pending'
      AND is_active = false
      AND rejection_reason IS NULL
      AND admin_otp_verified = false
      AND otp_verified_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND p.role = 'clinic_owner'
      )
    )
  );

DROP POLICY IF EXISTS "Clinics: owners and super admin can update (restricted)" ON public.clinics;
CREATE POLICY "Clinics: owners and super admin can update (restricted)"
  ON public.clinics FOR UPDATE
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      owner_id = (SELECT auth.uid())
      AND (SELECT private.clinic_approval_fields_unchanged(
        id,
        approval_status,
        is_active,
        rejection_reason,
        admin_otp_verified,
        otp_verified_at,
        admin_mobile_number
      ))
    )
  );

-- 3. Require approval + active + verified owner role + admin OTP verification
CREATE OR REPLACE FUNCTION private.is_approved_clinic_owner(p_clinic_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clinics c
    JOIN public.profiles p ON p.id = (SELECT auth.uid())
    WHERE c.id = p_clinic_id
      AND c.owner_id = (SELECT auth.uid())
      AND p.role = 'clinic_owner'
      AND c.approval_status = 'approved'
      AND c.is_active = true
      AND c.admin_otp_verified = true
  );
$$;

REVOKE ALL ON FUNCTION private.is_approved_clinic_owner(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_approved_clinic_owner(uuid) TO authenticated, service_role;

-- 4. Update clinic application submission RPC:
--    - Does NOT require phone OTP verification at submission time
--    - Keeps applicant role as 'user' (no premature promotion)
--    - Saves clinic with approval_status = 'pending', is_active = false
DROP FUNCTION IF EXISTS public.register_clinic_owner(text, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.register_clinic_owner(
  p_clinic_name text,
  p_phone_number text,
  p_email text,
  p_address text,
  p_city text,
  p_state text,
  p_admin_mobile_number text DEFAULT NULL
)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := (SELECT auth.uid());
  v_role text;
  v_admin_mobile text;
  v_clinic public.clinics;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_clinic_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_clinic_name)) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Clinic name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_phone_number IS NULL
     OR p_phone_number !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(pg_catalog.regexp_replace(p_phone_number, '[^0-9]', '', 'g')) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic phone number.' USING ERRCODE = '22023';
  END IF;
  IF p_email IS NULL
     OR pg_catalog.char_length(pg_catalog.btrim(p_email)) > 254
     OR pg_catalog.btrim(p_email) !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$' THEN
    RAISE EXCEPTION 'Enter a valid clinic email address.' USING ERRCODE = '22023';
  END IF;
  IF p_address IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_address)) NOT BETWEEN 1 AND 300 THEN
    RAISE EXCEPTION 'Clinic address is required and must be at most 300 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_city IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_city)) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Clinic city is required and must be at most 100 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_state IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_state)) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Clinic state is required and must be at most 100 characters.' USING ERRCODE = '22023';
  END IF;

  v_admin_mobile := COALESCE(NULLIF(pg_catalog.btrim(p_admin_mobile_number), ''), pg_catalog.btrim(p_phone_number));
  IF v_admin_mobile !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(pg_catalog.regexp_replace(v_admin_mobile, '[^0-9]', '', 'g')) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic admin mobile number.' USING ERRCODE = '22023';
  END IF;

  SELECT p.role::text
  INTO v_role
  FROM public.profiles p
  WHERE p.id = v_user_id;

  IF v_role IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'Only patient accounts can complete clinic onboarding applications.'
      USING ERRCODE = '42501';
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
    pg_catalog.btrim(p_clinic_name),
    v_user_id,
    pg_catalog.btrim(p_phone_number),
    v_admin_mobile,
    pg_catalog.lower(pg_catalog.btrim(p_email)),
    pg_catalog.btrim(p_address),
    pg_catalog.btrim(p_city),
    pg_catalog.btrim(p_state),
    false,
    'pending',
    NULL,
    false,
    NULL
  )
  RETURNING * INTO v_clinic;

  RETURN v_clinic;
END;
$$;

REVOKE ALL ON FUNCTION public.register_clinic_owner(text, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_clinic_owner(text, text, text, text, text, text, text) TO authenticated, service_role;

-- 5. Super Admin approval sets approval_status = 'approved' while keeping
--    is_active = false until admin mobile OTP verification succeeds.
CREATE OR REPLACE FUNCTION private.approve_clinic(p_clinic_id uuid)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clinic public.clinics;
BEGIN
  IF NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can approve clinics.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.clinics
  SET approval_status = 'approved',
      is_active = false,
      rejection_reason = NULL,
      admin_otp_verified = false,
      otp_verified_at = NULL
  WHERE id = p_clinic_id
    AND approval_status = 'pending'
  RETURNING * INTO v_clinic;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_clinic;
END;
$$;

CREATE OR REPLACE FUNCTION private.reject_clinic(p_clinic_id uuid, p_rejection_reason text DEFAULT NULL)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clinic public.clinics;
BEGIN
  IF NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can reject clinics.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.clinics
  SET approval_status = 'rejected',
      is_active = false,
      rejection_reason = p_rejection_reason,
      admin_otp_verified = false,
      otp_verified_at = NULL
  WHERE id = p_clinic_id
    AND approval_status = 'pending'
  RETURNING * INTO v_clinic;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_clinic;
END;
$$;

-- 6. Extend resubmit_clinic_application to support updating admin_mobile_number
DROP FUNCTION IF EXISTS public.resubmit_clinic_application(uuid, text, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.resubmit_clinic_application(
  p_clinic_id uuid,
  p_clinic_name text DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_email text DEFAULT NULL,
  p_address text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_state text DEFAULT NULL,
  p_admin_mobile_number text DEFAULT NULL
)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_existing public.clinics;
  v_updated public.clinics;
  v_name text;
  v_phone text;
  v_admin_mobile text;
  v_email text;
  v_address text;
  v_city text;
  v_state text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_clinic_id IS NULL THEN
    RAISE EXCEPTION 'clinic_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT c.*
  INTO v_existing
  FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_existing.owner_id IS DISTINCT FROM v_uid AND NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only the clinic applicant can resubmit this application.'
      USING ERRCODE = '42501';
  END IF;

  IF v_existing.approval_status <> 'rejected' THEN
    RAISE EXCEPTION 'Only rejected clinic applications can be resubmitted.'
      USING ERRCODE = 'P0001';
  END IF;

  v_name := COALESCE(NULLIF(pg_catalog.btrim(p_clinic_name), ''), v_existing.clinic_name);
  IF pg_catalog.char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'Clinic name must be between 2 and 120 characters.' USING ERRCODE = '22023';
  END IF;

  v_phone := COALESCE(NULLIF(pg_catalog.btrim(p_phone_number), ''), v_existing.phone_number);
  IF v_phone !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic phone number.' USING ERRCODE = '22023';
  END IF;

  v_admin_mobile := COALESCE(
    NULLIF(pg_catalog.btrim(p_admin_mobile_number), ''),
    NULLIF(pg_catalog.btrim(v_existing.admin_mobile_number), ''),
    v_phone
  );
  IF v_admin_mobile !~ '^[+0-9][0-9[:space:]().-]{6,19}$'
     OR pg_catalog.char_length(pg_catalog.regexp_replace(v_admin_mobile, '[^0-9]', '', 'g')) NOT BETWEEN 7 AND 15 THEN
    RAISE EXCEPTION 'Enter a valid clinic admin mobile number.' USING ERRCODE = '22023';
  END IF;

  v_email := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(p_email)), ''), v_existing.email);
  IF v_email IS NOT NULL AND (
    pg_catalog.char_length(v_email) > 254
    OR v_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$'
  ) THEN
    RAISE EXCEPTION 'Enter a valid clinic email address.' USING ERRCODE = '22023';
  END IF;

  v_address := COALESCE(NULLIF(pg_catalog.btrim(p_address), ''), v_existing.address);
  IF v_address IS NOT NULL AND pg_catalog.char_length(v_address) > 300 THEN
    RAISE EXCEPTION 'Clinic address must be at most 300 characters.' USING ERRCODE = '22023';
  END IF;

  v_city := COALESCE(NULLIF(pg_catalog.btrim(p_city), ''), v_existing.city);
  IF v_city IS NOT NULL AND pg_catalog.char_length(v_city) > 100 THEN
    RAISE EXCEPTION 'Clinic city must be at most 100 characters.' USING ERRCODE = '22023';
  END IF;

  v_state := COALESCE(NULLIF(pg_catalog.btrim(p_state), ''), v_existing.state);
  IF v_state IS NOT NULL AND pg_catalog.char_length(v_state) > 100 THEN
    RAISE EXCEPTION 'Clinic state must be at most 100 characters.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.clinics
  SET clinic_name = v_name,
      phone_number = v_phone,
      admin_mobile_number = v_admin_mobile,
      email = v_email,
      address = v_address,
      city = v_city,
      state = v_state,
      approval_status = 'pending',
      is_active = false,
      rejection_reason = NULL,
      admin_otp_verified = false,
      otp_verified_at = NULL
  WHERE id = p_clinic_id
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.resubmit_clinic_application(uuid, text, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resubmit_clinic_application(uuid, text, text, text, text, text, text, text) TO authenticated, service_role;

-- 7. Post-approval OTP activation RPC:
--    Requires:
--      a) Authenticated owner (or super_admin)
--      b) Clinic already approved by Super Admin (approval_status = 'approved')
--      c) Verified mobile OTP in auth.users matching clinic admin_mobile_number
--    Atomically promotes owner profile role (`user` -> `clinic_owner`) and
--    activates the clinic (`is_active = true`, `admin_otp_verified = true`).
CREATE OR REPLACE FUNCTION public.complete_clinic_otp_activation(
  p_clinic_id uuid
)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clinic public.clinics;
  v_updated public.clinics;
  v_owner_role text;
  v_auth_phone text;
  v_phone_confirmed_at timestamptz;
  v_auth_digits text;
  v_target_digits text;
  v_matches boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_clinic_id IS NULL THEN
    RAISE EXCEPTION 'clinic_id is required.' USING ERRCODE = '22023';
  END IF;

  SELECT c.*
  INTO v_clinic
  FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_clinic.owner_id IS DISTINCT FROM v_uid AND NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only the registered clinic applicant can activate this clinic.'
      USING ERRCODE = '42501';
  END IF;

  IF v_clinic.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Clinic must be approved by a Super Admin before OTP activation.'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT u.phone, u.phone_confirmed_at
  INTO v_auth_phone, v_phone_confirmed_at
  FROM auth.users u
  WHERE u.id = v_clinic.owner_id;

  IF v_phone_confirmed_at IS NULL OR NULLIF(pg_catalog.btrim(COALESCE(v_auth_phone, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Complete OTP verification for the registered clinic admin mobile number before activating.'
      USING ERRCODE = '42501';
  END IF;

  v_auth_digits := pg_catalog.regexp_replace(v_auth_phone, '[^0-9]', '', 'g');
  v_target_digits := pg_catalog.regexp_replace(
    COALESCE(NULLIF(pg_catalog.btrim(v_clinic.admin_mobile_number), ''), v_clinic.phone_number),
    '[^0-9]',
    '',
    'g'
  );

  v_matches :=
    v_auth_digits <> ''
    AND v_target_digits <> ''
    AND (
      v_auth_digits = v_target_digits
      OR (pg_catalog.char_length(v_target_digits) = 10 AND v_auth_digits = '91' || v_target_digits)
      OR (pg_catalog.char_length(v_auth_digits) = 10 AND v_target_digits = '91' || v_auth_digits)
    );

  IF NOT v_matches THEN
    RAISE EXCEPTION 'Verified mobile number does not match the registered clinic admin mobile number.'
      USING ERRCODE = '42501';
  END IF;

  SELECT p.role::text
  INTO v_owner_role
  FROM public.profiles p
  WHERE p.id = v_clinic.owner_id
  FOR UPDATE;

  IF v_owner_role = 'doctor' THEN
    RAISE EXCEPTION 'Doctor accounts cannot be promoted to clinic_owner.'
      USING ERRCODE = '42501';
  END IF;

  IF v_owner_role = 'user' THEN
    UPDATE public.profiles
    SET role = 'clinic_owner'
    WHERE id = v_clinic.owner_id
      AND role = 'user';
  END IF;

  UPDATE public.clinics
  SET is_active = true,
      admin_otp_verified = true,
      otp_verified_at = COALESCE(otp_verified_at, now())
  WHERE id = p_clinic_id
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_clinic_otp_activation(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_clinic_otp_activation(uuid) TO authenticated, service_role;

COMMIT;
