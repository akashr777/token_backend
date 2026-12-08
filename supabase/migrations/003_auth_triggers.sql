-- =============================================================================
-- Migration: 003_auth_triggers.sql
-- Purpose:
--   1. Automatically create a public.profiles row when a new auth.users row
--      is created (supporting mobile OTP, email, or admin-created staff users).
--   2. Sync verified phone numbers from auth.users -> public.profiles when
--      OTP verification completes.
--   3. Prevent users from escalating their own public.profiles.role.
--   4. Auto-initialize public.queue_states when a session_date is created.
--   5. Auto-update public.queue_states.updated_at on changes.
--
-- Security Notes:
--   - Never trusts raw_user_meta_data for roles; only raw_app_meta_data (which
--     can only be written by service_role / Admin API) can seed a non-'user' role.
--   - Trigger functions live in `private` schema so they are not exposed via
--     the public Data API (/rest/v1/rpc/...).
--
-- Depends on: 001_schema_updates.sql
-- =============================================================================

BEGIN;

-- 1. Super-admin helper (used by role-protection trigger and RLS in 004)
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

-- 2. Auto-create profile when a new auth user signs up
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

  -- Only trust app_metadata (server-controlled) for privileged initial roles
  v_app_role := NEW.raw_app_meta_data ->> 'role';
  IF v_app_role IS NULL OR v_app_role NOT IN ('user', 'clinic_owner', 'doctor', 'receptionist', 'super_admin') THEN
    v_app_role := 'user';
  END IF;

  INSERT INTO public.profiles (id, full_name, mobile_number, role)
  VALUES (NEW.id, v_full_name, v_mobile, v_app_role)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_new_user();

-- 3. Sync verified mobile number from auth.users to public.profiles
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
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_phone_verified ON auth.users;
CREATE TRIGGER on_auth_user_phone_verified
  AFTER UPDATE OF phone, phone_confirmed_at ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.sync_verified_phone_to_profile();

-- 4. Protect public.profiles.role from self-escalation
-- IMPORTANT: Must be SECURITY INVOKER so current_user reflects the calling role.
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

DROP TRIGGER IF EXISTS trg_protect_profile_role ON public.profiles;
CREATE TRIGGER trg_protect_profile_role
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_profile_role();

-- 5. Auto-initialize queue_states when a session_date is created
CREATE OR REPLACE FUNCTION private.init_queue_state_for_session_date()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (NEW.id, 0, 1)
  ON CONFLICT (session_date_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_init_queue_state ON public.session_dates;
CREATE TRIGGER trg_init_queue_state
  AFTER INSERT ON public.session_dates
  FOR EACH ROW
  EXECUTE FUNCTION private.init_queue_state_for_session_date();

-- 6. Maintain queue_states.updated_at automatically
CREATE OR REPLACE FUNCTION private.set_queue_state_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_queue_states_updated_at ON public.queue_states;
CREATE TRIGGER trg_queue_states_updated_at
  BEFORE UPDATE ON public.queue_states
  FOR EACH ROW
  EXECUTE FUNCTION private.set_queue_state_updated_at();

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP TRIGGER IF EXISTS trg_queue_states_updated_at ON public.queue_states;
--   DROP TRIGGER IF EXISTS trg_init_queue_state ON public.session_dates;
--   DROP TRIGGER IF EXISTS trg_protect_profile_role ON public.profiles;
--   DROP TRIGGER IF EXISTS on_auth_user_phone_verified ON auth.users;
--   DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
--   DROP FUNCTION IF EXISTS private.set_queue_state_updated_at();
--   DROP FUNCTION IF EXISTS private.init_queue_state_for_session_date();
--   DROP FUNCTION IF EXISTS private.protect_profile_role();
--   DROP FUNCTION IF EXISTS private.sync_verified_phone_to_profile();
--   DROP FUNCTION IF EXISTS private.handle_new_user();
--   DROP FUNCTION IF EXISTS private.is_super_admin();
-- =============================================================================
