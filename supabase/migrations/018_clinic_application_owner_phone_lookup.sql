BEGIN;

CREATE OR REPLACE FUNCTION private.is_verified_application_admin(
  p_admin_mobile_digits text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((
    SELECT
      u.phone_confirmed_at IS NOT NULL
      AND private.phone_digits_match(u.phone, p_admin_mobile_digits)
    FROM auth.users u
    WHERE u.id = (SELECT auth.uid())
  ), false);
$$;

REVOKE ALL ON FUNCTION private.is_verified_application_admin(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_verified_application_admin(text) TO authenticated, service_role;

DROP POLICY IF EXISTS "Clinic applications: super admin or matching user can select" ON public.clinic_applications;
CREATE POLICY "Clinic applications: super admin or matching user can select"
  ON public.clinic_applications FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR applicant_user_id = (SELECT auth.uid())
    OR claimed_by_profile_id = (SELECT auth.uid())
    OR (SELECT private.is_verified_application_admin(admin_mobile_digits))
  );

COMMIT;
