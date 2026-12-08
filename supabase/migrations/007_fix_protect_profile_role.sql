-- =============================================================================
-- Migration: 007_fix_protect_profile_role.sql
-- Purpose:
--   Ensure private.protect_profile_role() runs as SECURITY INVOKER so
--   current_user reflects the actual calling role ('authenticated', 'anon',
--   'service_role', or 'postgres') when checking for role self-escalation.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION private.protect_profile_role()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF current_user IN ('anon', 'authenticated')
       AND NOT private.is_super_admin() THEN
      RAISE EXCEPTION 'Unauthorized: user role cannot be modified directly'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

GRANT EXECUTE ON FUNCTION private.protect_profile_role() TO authenticated, service_role;

COMMIT;
