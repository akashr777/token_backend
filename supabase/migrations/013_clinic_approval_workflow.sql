-- =============================================================================
-- Migration: 013_clinic_approval_workflow.sql
-- Purpose:
--   1. Add approval_status column to clinics table with values: pending, approved, rejected
--   2. Add rejection_reason column to clinics table for optional rejection explanation
--   3. Update register_clinic_owner to set approval_status = 'pending' and is_active = false
--   4. Create secure database functions for Super Admin to approve/reject clinics
--   5. Update RLS policies to enforce approval workflow
--   6. Prevent clinic owners from activating their own clinics
--   7. Restrict public booking for unapproved clinics
--
-- Security:
--   - Only super_admin can approve or reject clinics
--   - Clinic owners cannot modify approval_status or is_active
--   - RLS policies enforce approval status checks
--   - All functions use SECURITY DEFINER with proper permissions
-- =============================================================================

BEGIN;

-- 1. Add approval_status and rejection_reason columns to clinics table
ALTER TABLE public.clinics
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS rejection_reason text;

-- 2. Add constraint to ensure valid approval_status values
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clinics_approval_status_check'
      AND conrelid = 'public.clinics'::regclass
  ) THEN
    ALTER TABLE public.clinics
      ADD CONSTRAINT clinics_approval_status_check
      CHECK (approval_status IN ('pending', 'approved', 'rejected'));
  END IF;
END $$;

-- 3. Create index for pending approvals (Super Admin dashboard query)
CREATE INDEX IF NOT EXISTS idx_clinics_approval_status
  ON public.clinics (approval_status, created_at DESC)
  WHERE approval_status = 'pending';

-- 4. Update register_clinic_owner to set pending status and inactive
CREATE OR REPLACE FUNCTION public.register_clinic_owner(
  p_clinic_name text,
  p_phone_number text,
  p_email text,
  p_address text,
  p_city text,
  p_state text
)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_role text;
  v_clinic public.clinics;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM auth.users u
    WHERE u.id = v_user_id
      AND u.phone_confirmed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Verify your mobile number before registering a clinic.'
      USING ERRCODE = '42501';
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

  SELECT p.role::text
  INTO v_role
  FROM public.profiles p
  WHERE p.id = v_user_id
  FOR UPDATE;

  IF v_role IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'Only patient accounts can complete clinic owner onboarding.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.profiles
  SET role = 'clinic_owner'
  WHERE id = v_user_id
    AND role = 'user';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account role changed; reload and try again.' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.clinics (
    clinic_name,
    owner_id,
    phone_number,
    email,
    address,
    city,
    state,
    is_active,
    approval_status
  ) VALUES (
    pg_catalog.btrim(p_clinic_name),
    v_user_id,
    pg_catalog.btrim(p_phone_number),
    pg_catalog.lower(pg_catalog.btrim(p_email)),
    pg_catalog.btrim(p_address),
    pg_catalog.btrim(p_city),
    pg_catalog.btrim(p_state),
    false,
    'pending'
  )
  RETURNING * INTO v_clinic;

  RETURN v_clinic;
END;
$$;

-- 5. Create private helper function to check if user is super_admin
CREATE OR REPLACE FUNCTION private.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'super_admin'
  );
$$;

-- 6. Create secure function for Super Admin to approve clinic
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
      is_active = true,
      rejection_reason = NULL
  WHERE id = p_clinic_id
    AND approval_status = 'pending'
  RETURNING * INTO v_clinic;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_clinic;
END;
$$;

-- 7. Create secure function for Super Admin to reject clinic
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
      rejection_reason = p_rejection_reason
  WHERE id = p_clinic_id
    AND approval_status = 'pending'
  RETURNING * INTO v_clinic;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Clinic not found or not in pending status.' USING ERRCODE = 'P0002';
  END IF;

  RETURN v_clinic;
END;
$$;

-- 8. Revoke public execute on private functions
REVOKE ALL ON FUNCTION private.approve_clinic(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.reject_clinic(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.approve_clinic(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.reject_clinic(uuid, text) TO service_role;

-- 9. Create public RPC functions for Super Admin to call (wrappers)
CREATE OR REPLACE FUNCTION public.approve_clinic_application(p_clinic_id uuid)
RETURNS public.clinics
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.approve_clinic(p_clinic_id);
$$;

CREATE OR REPLACE FUNCTION public.reject_clinic_application(p_clinic_id uuid, p_rejection_reason text DEFAULT NULL)
RETURNS public.clinics
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.reject_clinic(p_clinic_id, p_rejection_reason);
$$;

REVOKE ALL ON FUNCTION public.approve_clinic_application(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reject_clinic_application(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_clinic_application(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reject_clinic_application(uuid, text) TO authenticated, service_role;

-- 10. Update RLS policies to enforce approval workflow

-- Drop existing clinics policies that need updating
DROP POLICY IF EXISTS "Clinics: public can view active clinics" ON public.clinics;
DROP POLICY IF EXISTS "Clinics: owners, staff, doctors, and super admin can view" ON public.clinics;
DROP POLICY IF EXISTS "Clinics: clinic owners and super admin can create" ON public.clinics;
DROP POLICY IF EXISTS "Clinics: owners and super admin can update" ON public.clinics;

-- Updated: Public can only view approved and active clinics
CREATE POLICY "Clinics: public can view approved active clinics"
  ON public.clinics FOR SELECT
  TO anon, authenticated
  USING (is_active = true AND approval_status = 'approved');

-- Updated: Owners, staff, doctors, and super admin can view their clinics regardless of approval status
CREATE POLICY "Clinics: owners, staff, doctors, and super admin can view"
  ON public.clinics FOR SELECT
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_staff(id))
    OR (SELECT private.is_clinic_doctor(id))
  );

-- Updated: Clinic owners and super admin can create clinics (will have pending status)
CREATE POLICY "Clinics: clinic owners and super admin can create"
  ON public.clinics FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      owner_id = (SELECT auth.uid())
      AND EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND p.role = 'clinic_owner'
      )
    )
  );

-- Updated: Owners and super admin can update, but NOT approval_status or is_active (for owners)
CREATE POLICY "Clinics: owners and super admin can update (restricted)"
  ON public.clinics FOR UPDATE
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  )
  WITH CHECK (
    -- Super admin can update everything
    (SELECT private.is_super_admin())
    OR
    -- Clinic owners can update everything EXCEPT approval_status and is_active
    (
      owner_id = (SELECT auth.uid())
      AND approval_status = (SELECT approval_status FROM public.clinics WHERE id = clinics.id)
      AND is_active = (SELECT is_active FROM public.clinics WHERE id = clinics.id)
    )
  );

-- 11. Update helper functions to check approval status

-- Update is_session_publicly_active to check clinic approval
CREATE OR REPLACE FUNCTION private.is_session_publicly_active(p_session_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.doctor_sessions ds
    JOIN public.doctors d ON d.id = ds.doctor_id
    JOIN public.clinics c ON c.id = d.clinic_id
    WHERE ds.id = p_session_id
      AND ds.is_active = true
      AND d.is_active = true
      AND c.is_active = true
      AND c.approval_status = 'approved'
  );
$$;

-- Update is_session_date_publicly_active to check clinic approval
CREATE OR REPLACE FUNCTION private.is_session_date_publicly_active(p_session_date_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.session_dates sd
    JOIN public.doctor_sessions ds ON ds.id = sd.session_id
    JOIN public.doctors d ON d.id = ds.doctor_id
    JOIN public.clinics c ON c.id = d.clinic_id
    WHERE sd.id = p_session_date_id
      AND sd.is_enabled = true
      AND ds.is_active = true
      AND d.is_active = true
      AND c.is_active = true
      AND c.approval_status = 'approved'
  );
$$;

-- Update is_doctor_and_clinic_active to check clinic approval
CREATE OR REPLACE FUNCTION private.is_doctor_and_clinic_active(p_doctor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.doctors d
    JOIN public.clinics c ON c.id = d.clinic_id
    WHERE d.id = p_doctor_id
      AND d.is_active = true
      AND c.is_active = true
      AND c.approval_status = 'approved'
  );
$$;

-- Update get_public_doctors to check clinic approval
CREATE OR REPLACE FUNCTION public.get_public_doctors(p_clinic_id uuid DEFAULT NULL)
RETURNS TABLE (
  id uuid,
  clinic_id uuid,
  full_name text,
  specialization text,
  is_active boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    d.id,
    d.clinic_id,
    d.full_name,
    d.specialization,
    d.is_active
  FROM public.doctors d
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE d.is_active = true
    AND c.is_active = true
    AND c.approval_status = 'approved'
    AND (p_clinic_id IS NULL OR d.clinic_id = p_clinic_id)
  ORDER BY d.full_name;
$$;

-- 12. Set existing clinics to approved (for backward compatibility)
UPDATE public.clinics
SET approval_status = 'approved'
WHERE approval_status IS NULL OR approval_status = 'approved';

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP FUNCTION IF EXISTS public.reject_clinic_application(uuid, text);
--   DROP FUNCTION IF EXISTS public.approve_clinic_application(uuid);
--   DROP FUNCTION IF EXISTS private.reject_clinic(uuid, text);
--   DROP FUNCTION IF EXISTS private.approve_clinic(uuid);
--   DROP INDEX IF EXISTS public.idx_clinics_approval_status;
--   ALTER TABLE public.clinics DROP CONSTRAINT IF EXISTS clinics_approval_status_check;
--   ALTER TABLE public.clinics DROP COLUMN IF EXISTS rejection_reason, DROP COLUMN IF EXISTS approval_status;
--   (Restore original register_clinic_owner, helper functions, and RLS policies)
-- =============================================================================
