-- Atomic, authenticated patient-to-clinic-owner onboarding.
-- The profile role guard remains in place: only this narrowly scoped function
-- may promote a patient, and it does so in the same transaction as clinic insert.

BEGIN;

CREATE OR REPLACE FUNCTION private.prevent_duplicate_owner_clinic()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_duplicate boolean;
  v_lock_key integer;
BEGIN
  v_lock_key := pg_catalog.hashtext(
    NEW.owner_id::text || ':' || pg_catalog.lower(pg_catalog.btrim(NEW.clinic_name))
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);

  IF TG_OP = 'UPDATE' THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.clinics c
      WHERE c.owner_id = NEW.owner_id
        AND pg_catalog.lower(pg_catalog.btrim(c.clinic_name)) =
            pg_catalog.lower(pg_catalog.btrim(NEW.clinic_name))
        AND c.id <> OLD.id
    ) INTO v_duplicate;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM public.clinics c
      WHERE c.owner_id = NEW.owner_id
        AND pg_catalog.lower(pg_catalog.btrim(c.clinic_name)) =
            pg_catalog.lower(pg_catalog.btrim(NEW.clinic_name))
    ) INTO v_duplicate;
  END IF;

  IF v_duplicate THEN
    RAISE EXCEPTION 'This clinic is already registered to this owner.'
      USING ERRCODE = '23505', CONSTRAINT = 'clinics_owner_name_key';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.prevent_duplicate_owner_clinic() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_prevent_duplicate_owner_clinic ON public.clinics;
CREATE TRIGGER trg_prevent_duplicate_owner_clinic
  BEFORE INSERT OR UPDATE OF owner_id, clinic_name ON public.clinics
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_duplicate_owner_clinic();

CREATE UNIQUE INDEX IF NOT EXISTS clinics_owner_name_key
  ON public.clinics (owner_id, pg_catalog.lower(pg_catalog.btrim(clinic_name)));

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
    is_active
  ) VALUES (
    pg_catalog.btrim(p_clinic_name),
    v_user_id,
    pg_catalog.btrim(p_phone_number),
    pg_catalog.lower(pg_catalog.btrim(p_email)),
    pg_catalog.btrim(p_address),
    pg_catalog.btrim(p_city),
    pg_catalog.btrim(p_state),
    true
  )
  RETURNING * INTO v_clinic;

  RETURN v_clinic;
END;
$$;

REVOKE ALL ON FUNCTION public.register_clinic_owner(text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_clinic_owner(text, text, text, text, text, text) TO authenticated;

COMMIT;
