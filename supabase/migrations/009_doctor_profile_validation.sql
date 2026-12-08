-- =============================================================================
-- Migration: 009_doctor_profile_validation.sql
-- Purpose:
--   1. Enforce at database level that public.doctors.profile_id (when non-NULL)
--      can ONLY reference a public.profiles row with role = 'doctor'.
--   2. Provide a minimal, zero-PII SECURITY DEFINER RPC for clinic owners and
--      super admins to validate doctor profile eligibility via the API without
--      weakening public.profiles RLS.
--
-- Security & Compatibility:
--   - Preserves unlinked doctors (profile_id IS NULL).
--   - Preserves multi-clinic doctor support (same doctor profile_id across
--     different clinic_ids, while UNIQUE (clinic_id, profile_id) still blocks
--     duplicates within the same clinic).
--   - Preserves super_admin permissions and private.protect_profile_role().
--   - Does NOT modify or weaken any RLS policy on public.profiles or public.doctors.
--
-- Depends on: 001_schema_updates.sql, 003_auth_triggers.sql, 004_security_policies.sql
-- =============================================================================

BEGIN;

-- 1. Trigger function: only profiles with role = 'doctor' may link to public.doctors.profile_id
CREATE OR REPLACE FUNCTION private.validate_doctor_profile_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text;
BEGIN
  IF NEW.profile_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT p.role
  INTO v_role
  FROM public.profiles p
  WHERE p.id = NEW.profile_id;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Referenced profile does not exist'
      USING ERRCODE = '23503';
  END IF;

  IF v_role <> 'doctor' THEN
    RAISE EXCEPTION 'Only profiles with role = ''doctor'' can be linked to a doctor record'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.validate_doctor_profile_link() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.validate_doctor_profile_link() TO authenticated, service_role;

DROP TRIGGER IF EXISTS trg_validate_doctor_profile_link ON public.doctors;
CREATE TRIGGER trg_validate_doctor_profile_link
  BEFORE INSERT OR UPDATE OF profile_id ON public.doctors
  FOR EACH ROW
  EXECUTE FUNCTION private.validate_doctor_profile_link();

-- 2. Zero-PII RPC for API validation by clinic_owner / super_admin without exposing public.profiles
CREATE OR REPLACE FUNCTION public.check_doctor_profile_eligibility(p_profile_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_role text;
  v_target_role text;
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  SELECT p.role
  INTO v_caller_role
  FROM public.profiles p
  WHERE p.id = (SELECT auth.uid());

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('clinic_owner', 'super_admin') THEN
    RAISE EXCEPTION 'Only clinic owners or super admins can validate doctor profiles'
      USING ERRCODE = '42501';
  END IF;

  IF p_profile_id IS NULL THEN
    RETURN 'not_found';
  END IF;

  SELECT p.role
  INTO v_target_role
  FROM public.profiles p
  WHERE p.id = p_profile_id;

  IF v_target_role IS NULL THEN
    RETURN 'not_found';
  END IF;

  IF v_target_role <> 'doctor' THEN
    RETURN 'invalid_role';
  END IF;

  RETURN 'eligible';
END;
$$;

REVOKE ALL ON FUNCTION public.check_doctor_profile_eligibility(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_doctor_profile_eligibility(uuid) TO authenticated, service_role;

COMMIT;
