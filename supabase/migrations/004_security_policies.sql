-- =============================================================================
-- Migration: 004_security_policies.sql
-- Purpose:
--   1. Create private SECURITY DEFINER helper functions (non-recursive RLS,
--      cached auth.uid(), not exposed on Data API).
--   2. Expose safe public doctor browsing via public.get_public_doctors()
--      without exposing doctors.phone_number, doctors.email, or profile_id.
--   3. Replace all existing policies (fixing auth_rls_initplan warnings) and
--      add complete RLS policies for all 9 tables and all roles:
--      anon, patient (user), clinic_owner, doctor, receptionist, super_admin.
--   4. Revoke public execute on public.rls_auto_enable() (lints 0028/0029).
--
-- Depends on: 001_schema_updates.sql, 002_clinic_staff.sql, 003_auth_triggers.sql
-- =============================================================================

BEGIN;

-- Allow RLS policy expressions evaluated by anon/authenticated to call private helpers.
-- Note: `private` is NOT in PostgREST exposed schemas, so these helpers cannot be
-- called over /rest/v1/rpc/*.
GRANT USAGE ON SCHEMA private TO anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 1. Private RLS helper functions
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.is_clinic_owner(p_clinic_id uuid)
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
      AND c.owner_id = (SELECT auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION private.is_clinic_staff(
  p_clinic_id uuid,
  p_require_booking boolean DEFAULT false,
  p_require_queue boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clinic_staff cs
    WHERE cs.clinic_id = p_clinic_id
      AND cs.profile_id = (SELECT auth.uid())
      AND cs.is_active = true
      AND (NOT p_require_booking OR cs.can_create_bookings)
      AND (NOT p_require_queue OR cs.can_manage_queue)
  );
$$;

CREATE OR REPLACE FUNCTION private.is_clinic_doctor(p_clinic_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.doctors d
    WHERE d.clinic_id = p_clinic_id
      AND d.profile_id = (SELECT auth.uid())
      AND d.is_active = true
  );
$$;

CREATE OR REPLACE FUNCTION private.is_doctor_self(
  p_doctor_id uuid,
  p_require_queue boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.doctors d
    WHERE d.id = p_doctor_id
      AND d.profile_id = (SELECT auth.uid())
      AND d.is_active = true
      AND (NOT p_require_queue OR d.can_manage_queue)
  );
$$;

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
  );
$$;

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
  );
$$;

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
  );
$$;

CREATE OR REPLACE FUNCTION private.get_doctor_clinic_id(p_doctor_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT d.clinic_id
  FROM public.doctors d
  WHERE d.id = p_doctor_id;
$$;

CREATE OR REPLACE FUNCTION private.get_session_clinic_id(p_session_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT d.clinic_id
  FROM public.doctor_sessions ds
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE ds.id = p_session_id;
$$;

CREATE OR REPLACE FUNCTION private.get_session_date_clinic_id(p_session_date_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT d.clinic_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = p_session_date_id;
$$;

CREATE OR REPLACE FUNCTION private.get_session_date_doctor_id(p_session_date_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT ds.doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  WHERE sd.id = p_session_date_id;
$$;

CREATE OR REPLACE FUNCTION private.is_patient_visible_to_clinic_team(
  p_patient_id uuid,
  p_patient_clinic_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    -- Walk-in / clinic-created patient belonging to owner's or receptionist's clinic
    (
      p_patient_clinic_id IS NOT NULL
      AND (
        private.is_clinic_owner(p_patient_clinic_id)
        OR private.is_clinic_staff(p_patient_clinic_id)
      )
    )
    OR
    -- Any patient who has booked at the clinic (owner/staff) or with the doctor
    EXISTS (
      SELECT 1
      FROM public.bookings b
      JOIN public.session_dates sd ON sd.id = b.session_date_id
      JOIN public.doctor_sessions ds ON ds.id = sd.session_id
      JOIN public.doctors d ON d.id = ds.doctor_id
      WHERE b.patient_id = p_patient_id
        AND (
          private.is_clinic_owner(d.clinic_id)
          OR private.is_clinic_staff(d.clinic_id)
          OR (d.profile_id = (SELECT auth.uid()) AND d.is_active = true)
        )
    );
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  private.is_super_admin(),
  private.is_clinic_owner(uuid),
  private.is_clinic_staff(uuid, boolean, boolean),
  private.is_clinic_doctor(uuid),
  private.is_doctor_self(uuid, boolean),
  private.get_doctor_clinic_id(uuid),
  private.get_session_clinic_id(uuid),
  private.get_session_date_clinic_id(uuid),
  private.get_session_date_doctor_id(uuid),
  private.is_patient_visible_to_clinic_team(uuid, uuid)
  TO authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  private.is_doctor_and_clinic_active(uuid),
  private.is_session_publicly_active(uuid),
  private.is_session_date_publicly_active(uuid)
  TO anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. Safe public doctor directory function (hides email, phone_number, profile_id)
-- -----------------------------------------------------------------------------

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
    AND (p_clinic_id IS NULL OR d.clinic_id = p_clinic_id)
  ORDER BY d.full_name;
$$;

REVOKE ALL ON FUNCTION public.get_public_doctors(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_doctors(uuid) TO anon, authenticated, service_role;

-- Restrict direct table privileges for anon on private-data tables
REVOKE ALL ON public.profiles FROM anon;
REVOKE ALL ON public.doctors FROM anon;
REVOKE ALL ON public.clinic_staff FROM anon;
REVOKE ALL ON public.patients FROM anon;
REVOKE ALL ON public.bookings FROM anon;

-- Keep anon strictly read-only on public directory / queue tables
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.clinics FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.doctor_sessions FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.session_dates FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.queue_states FROM anon;

-- Clean up Supabase built-in DDL helper RPC exposure warning (lints 0028/0029)
REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 3. Drop old policies cleanly before recreating optimized policies
-- -----------------------------------------------------------------------------

DROP POLICY IF EXISTS "Users can view their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;

DROP POLICY IF EXISTS "Owners can view their clinics" ON public.clinics;
DROP POLICY IF EXISTS "Owners can register clinics" ON public.clinics;

DROP POLICY IF EXISTS "Clinic owners can view doctors" ON public.doctors;
DROP POLICY IF EXISTS "Clinic owners can add doctors" ON public.doctors;

DROP POLICY IF EXISTS "Clinic owners can view doctor sessions" ON public.doctor_sessions;
DROP POLICY IF EXISTS "Clinic owners can create doctor sessions" ON public.doctor_sessions;

DROP POLICY IF EXISTS "Clinic owners can view session dates" ON public.session_dates;
DROP POLICY IF EXISTS "Clinic owners can create session dates" ON public.session_dates;

-- -----------------------------------------------------------------------------
-- 4. RLS Policies: public.profiles
-- -----------------------------------------------------------------------------

CREATE POLICY "Profiles: select own, clinic team, or super admin"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR EXISTS (
      SELECT 1
      FROM public.clinic_staff cs
      WHERE cs.profile_id = profiles.id
        AND (SELECT private.is_clinic_owner(cs.clinic_id))
    )
    OR EXISTS (
      SELECT 1
      FROM public.doctors d
      WHERE d.profile_id = profiles.id
        AND (SELECT private.is_clinic_owner(d.clinic_id))
    )
  );

CREATE POLICY "Profiles: update own or super admin"
  ON public.profiles FOR UPDATE
  TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  )
  WITH CHECK (
    id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  );

-- -----------------------------------------------------------------------------
-- 5. RLS Policies: public.clinics
-- -----------------------------------------------------------------------------

CREATE POLICY "Clinics: public can view active clinics"
  ON public.clinics FOR SELECT
  TO anon, authenticated
  USING (is_active = true);

CREATE POLICY "Clinics: owners, staff, doctors, and super admin can view"
  ON public.clinics FOR SELECT
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_staff(id))
    OR (SELECT private.is_clinic_doctor(id))
  );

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

CREATE POLICY "Clinics: owners and super admin can update"
  ON public.clinics FOR UPDATE
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  )
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  );

CREATE POLICY "Clinics: super admin or owner can delete"
  ON public.clinics FOR DELETE
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  );

-- -----------------------------------------------------------------------------
-- 6. RLS Policies: public.doctors (contact info protected from anon & patients)
-- -----------------------------------------------------------------------------

CREATE POLICY "Doctors: authorized clinic team, doctor self, and super admin can view"
  ON public.doctors FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
    OR (SELECT private.is_clinic_staff(clinic_id))
    OR profile_id = (SELECT auth.uid())
  );

CREATE POLICY "Doctors: clinic owners and super admin can add"
  ON public.doctors FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

CREATE POLICY "Doctors: clinic owners and super admin can update"
  ON public.doctors FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

CREATE POLICY "Doctors: clinic owners and super admin can delete"
  ON public.doctors FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

-- -----------------------------------------------------------------------------
-- 7. RLS Policies: public.clinic_staff
-- -----------------------------------------------------------------------------

CREATE POLICY "Clinic staff: owners, staff self, and super admin can view"
  ON public.clinic_staff FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
    OR profile_id = (SELECT auth.uid())
  );

CREATE POLICY "Clinic staff: clinic owners and super admin can add"
  ON public.clinic_staff FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

CREATE POLICY "Clinic staff: clinic owners and super admin can update"
  ON public.clinic_staff FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

CREATE POLICY "Clinic staff: clinic owners and super admin can delete"
  ON public.clinic_staff FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
  );

-- -----------------------------------------------------------------------------
-- 8. RLS Policies: public.doctor_sessions
-- -----------------------------------------------------------------------------

CREATE POLICY "Doctor sessions: public can view active sessions"
  ON public.doctor_sessions FOR SELECT
  TO anon, authenticated
  USING (
    is_active = true
    AND (SELECT private.is_doctor_and_clinic_active(doctor_id))
  );

CREATE POLICY "Doctor sessions: clinic team, doctor, and super admin can view"
  ON public.doctor_sessions FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
    OR (SELECT private.is_clinic_staff(private.get_doctor_clinic_id(doctor_id)))
    OR (SELECT private.is_doctor_self(doctor_id))
  );

CREATE POLICY "Doctor sessions: clinic owners and super admin can create"
  ON public.doctor_sessions FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

CREATE POLICY "Doctor sessions: clinic owners and super admin can update"
  ON public.doctor_sessions FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

CREATE POLICY "Doctor sessions: clinic owners and super admin can delete"
  ON public.doctor_sessions FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

-- -----------------------------------------------------------------------------
-- 9. RLS Policies: public.session_dates
-- -----------------------------------------------------------------------------

CREATE POLICY "Session dates: public can view enabled dates"
  ON public.session_dates FOR SELECT
  TO anon, authenticated
  USING (
    is_enabled = true
    AND (SELECT private.is_session_publicly_active(session_id))
  );

CREATE POLICY "Session dates: clinic team, doctor, and super admin can view"
  ON public.session_dates FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_clinic_id(session_id)))
    OR (
      SELECT EXISTS (
        SELECT 1
        FROM public.doctor_sessions ds
        WHERE ds.id = session_dates.session_id
          AND private.is_doctor_self(ds.doctor_id)
      )
    )
  );

CREATE POLICY "Session dates: clinic owners, staff, and super admin can create"
  ON public.session_dates FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_clinic_id(session_id), true, false))
  );

CREATE POLICY "Session dates: clinic owners, staff, and super admin can update"
  ON public.session_dates FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_clinic_id(session_id), true, false))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_clinic_id(session_id), true, false))
  );

CREATE POLICY "Session dates: clinic owners and super admin can delete"
  ON public.session_dates FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
  );

-- -----------------------------------------------------------------------------
-- 10. RLS Policies: public.patients
-- -----------------------------------------------------------------------------

CREATE POLICY "Patients: owners, clinic team, and super admin can view"
  ON public.patients FOR SELECT
  TO authenticated
  USING (
    owner_profile_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR (SELECT private.is_patient_visible_to_clinic_team(id, clinic_id))
  );

CREATE POLICY "Patients: users can add family profiles"
  ON public.patients FOR INSERT
  TO authenticated
  WITH CHECK (
    owner_profile_id = (SELECT auth.uid())
    AND clinic_id IS NULL
  );

CREATE POLICY "Patients: clinic owners, receptionists, and super admin can add walk-ins"
  ON public.patients FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND (
        (SELECT private.is_clinic_owner(clinic_id))
        OR (SELECT private.is_clinic_staff(clinic_id, true, false))
      )
    )
  );

CREATE POLICY "Patients: users can update own family profiles"
  ON public.patients FOR UPDATE
  TO authenticated
  USING (owner_profile_id = (SELECT auth.uid()))
  WITH CHECK (owner_profile_id = (SELECT auth.uid()));

CREATE POLICY "Patients: clinic team can update clinic walk-in patients"
  ON public.patients FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND owner_profile_id IS NULL
      AND (
        (SELECT private.is_clinic_owner(clinic_id))
        OR (SELECT private.is_clinic_staff(clinic_id, true, false))
      )
    )
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND owner_profile_id IS NULL
      AND (
        (SELECT private.is_clinic_owner(clinic_id))
        OR (SELECT private.is_clinic_staff(clinic_id, true, false))
      )
    )
  );

CREATE POLICY "Patients: users can delete own family profiles or super admin"
  ON public.patients FOR DELETE
  TO authenticated
  USING (
    owner_profile_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
  );

-- -----------------------------------------------------------------------------
-- 11. RLS Policies: public.bookings
--     Note: Writes from application clients use atomic RPCs (005 & 006)
--     to prevent token collisions, OTP bypass, or status tampering.
-- -----------------------------------------------------------------------------

CREATE POLICY "Bookings: patient owner, clinic team, doctor, and super admin can view"
  ON public.bookings FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR EXISTS (
      SELECT 1
      FROM public.patients p
      WHERE p.id = bookings.patient_id
        AND p.owner_profile_id = (SELECT auth.uid())
    )
    OR (SELECT private.is_clinic_owner(private.get_session_date_clinic_id(session_date_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_date_clinic_id(session_date_id)))
    OR (SELECT private.is_doctor_self(private.get_session_date_doctor_id(session_date_id)))
  );

CREATE POLICY "Bookings: super admin full access"
  ON public.bookings FOR ALL
  TO authenticated
  USING ((SELECT private.is_super_admin()))
  WITH CHECK ((SELECT private.is_super_admin()));

-- -----------------------------------------------------------------------------
-- 12. RLS Policies: public.queue_states
--     Note: Public visitors can view live queue status without login.
--     Queue updates go through atomic RPCs in 006_queue_functions.sql.
-- -----------------------------------------------------------------------------

CREATE POLICY "Queue states: public can view active live queues"
  ON public.queue_states FOR SELECT
  TO anon, authenticated
  USING ((SELECT private.is_session_date_publicly_active(session_date_id)));

CREATE POLICY "Queue states: clinic team, doctor, and super admin can view"
  ON public.queue_states FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_date_clinic_id(session_date_id)))
    OR (SELECT private.is_clinic_staff(private.get_session_date_clinic_id(session_date_id)))
    OR (SELECT private.is_doctor_self(private.get_session_date_doctor_id(session_date_id)))
  );

CREATE POLICY "Queue states: super admin full access"
  ON public.queue_states FOR ALL
  TO authenticated
  USING ((SELECT private.is_super_admin()))
  WITH CHECK ((SELECT private.is_super_admin()));

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   Drop policies created above and public.get_public_doctors(uuid),
--   restore original 10 policies if needed, and drop private helper functions.
-- =============================================================================
