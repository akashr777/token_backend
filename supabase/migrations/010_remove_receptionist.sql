-- =============================================================================
-- Migration: 010_remove_receptionist.sql
-- Purpose:
--   Completely remove the 'receptionist' application role and public.clinic_staff
--   table, helpers, RLS policy branches, and booking/queue RPC branches while
--   preserving user (patient), clinic_owner, doctor, and super_admin access.
--
-- Depends on: 001..009 migrations
-- =============================================================================

BEGIN;

-- 1. Remove clinic_staff references from public.profiles SELECT policy
DROP POLICY IF EXISTS "Profiles: select own, clinic team, or super admin" ON public.profiles;
CREATE POLICY "Profiles: select own, clinic team, or super admin"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR EXISTS (
      SELECT 1
      FROM public.doctors d
      WHERE d.profile_id = profiles.id
        AND (SELECT private.is_clinic_owner(d.clinic_id))
    )
  );

-- 2. Remove is_clinic_staff references from public.clinics SELECT policy
DROP POLICY IF EXISTS "Clinics: owners, staff, doctors, and super admin can view" ON public.clinics;
CREATE POLICY "Clinics: owners, doctors, and super admin can view"
  ON public.clinics FOR SELECT
  TO authenticated
  USING (
    owner_id = (SELECT auth.uid())
    OR (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_doctor(id))
  );

-- 3. Remove is_clinic_staff references from public.doctors SELECT policy
DROP POLICY IF EXISTS "Doctors: authorized clinic team, doctor self, and super admin can view" ON public.doctors;
CREATE POLICY "Doctors: authorized clinic owner, doctor self, and super admin can view"
  ON public.doctors FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(clinic_id))
    OR profile_id = (SELECT auth.uid())
  );

-- 4. Remove is_clinic_staff references from doctor_sessions, session_dates, patients, bookings, queue_states
DROP POLICY IF EXISTS "Doctor sessions: clinic team, doctor, and super admin can view" ON public.doctor_sessions;
CREATE POLICY "Doctor sessions: clinic owner, doctor, and super admin can view"
  ON public.doctor_sessions FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
    OR (SELECT private.is_doctor_self(doctor_id))
  );

DROP POLICY IF EXISTS "Session dates: clinic team, doctor, and super admin can view" ON public.session_dates;
CREATE POLICY "Session dates: clinic owner, doctor, and super admin can view"
  ON public.session_dates FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
    OR (
      SELECT EXISTS (
        SELECT 1
        FROM public.doctor_sessions ds
        WHERE ds.id = session_dates.session_id
          AND private.is_doctor_self(ds.doctor_id)
      )
    )
  );

DROP POLICY IF EXISTS "Session dates: clinic owners, staff, and super admin can create" ON public.session_dates;
CREATE POLICY "Session dates: clinic owners and super admin can create"
  ON public.session_dates FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
  );

DROP POLICY IF EXISTS "Session dates: clinic owners, staff, and super admin can update" ON public.session_dates;
CREATE POLICY "Session dates: clinic owners and super admin can update"
  ON public.session_dates FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_clinic_id(session_id)))
  );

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
    (
      p_patient_clinic_id IS NOT NULL
      AND private.is_clinic_owner(p_patient_clinic_id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.bookings b
      JOIN public.session_dates sd ON sd.id = b.session_date_id
      JOIN public.doctor_sessions ds ON ds.id = sd.session_id
      JOIN public.doctors d ON d.id = ds.doctor_id
      WHERE b.patient_id = p_patient_id
        AND (
          private.is_clinic_owner(d.clinic_id)
          OR (d.profile_id = (SELECT auth.uid()) AND d.is_active = true)
        )
    );
$$;

DROP POLICY IF EXISTS "Patients: clinic owners, receptionists, and super admin can add walk-ins" ON public.patients;
CREATE POLICY "Patients: clinic owners and super admin can add walk-ins"
  ON public.patients FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND (SELECT private.is_clinic_owner(clinic_id))
    )
  );

DROP POLICY IF EXISTS "Patients: clinic team can update clinic walk-in patients" ON public.patients;
CREATE POLICY "Patients: clinic owners and super admin can update clinic walk-in patients"
  ON public.patients FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND owner_profile_id IS NULL
      AND (SELECT private.is_clinic_owner(clinic_id))
    )
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (
      clinic_id IS NOT NULL
      AND owner_profile_id IS NULL
      AND (SELECT private.is_clinic_owner(clinic_id))
    )
  );

DROP POLICY IF EXISTS "Bookings: patient owner, clinic team, doctor, and super admin can view" ON public.bookings;
CREATE POLICY "Bookings: patient owner, clinic owner, doctor, and super admin can view"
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
    OR (SELECT private.is_doctor_self(private.get_session_date_doctor_id(session_date_id)))
  );

DROP POLICY IF EXISTS "Queue states: clinic team, doctor, and super admin can view" ON public.queue_states;
CREATE POLICY "Queue states: clinic owner, doctor, and super admin can view"
  ON public.queue_states FOR SELECT
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_clinic_owner(private.get_session_date_clinic_id(session_date_id)))
    OR (SELECT private.is_doctor_self(private.get_session_date_doctor_id(session_date_id)))
  );

-- 5. Remove is_clinic_staff branches from booking & queue RPC functions
CREATE OR REPLACE FUNCTION public.book_token(
  p_session_date_id uuid,
  p_patient_id uuid,
  p_booking_type text DEFAULT 'online'
)
RETURNS public.bookings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_phone_verified boolean;
  v_clinic_id uuid;
  v_token_limit integer;
  v_is_enabled boolean;
  v_session_active boolean;
  v_doctor_active boolean;
  v_clinic_active boolean;
  v_patient_owner uuid;
  v_patient_clinic uuid;
  v_next_token integer;
  v_booking public.bookings;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_booking_type NOT IN ('online', 'walk_in', 'phone') THEN
    RAISE EXCEPTION 'Invalid booking_type: %', p_booking_type USING ERRCODE = '22023';
  END IF;

  SELECT
    c.id,
    sd.token_limit,
    sd.is_enabled,
    ds.is_active,
    d.is_active,
    c.is_active
  INTO
    v_clinic_id,
    v_token_limit,
    v_is_enabled,
    v_session_active,
    v_doctor_active,
    v_clinic_active
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (COALESCE(v_is_enabled, false) AND COALESCE(v_session_active, false) AND COALESCE(v_doctor_active, false) AND COALESCE(v_clinic_active, false)) THEN
    RAISE EXCEPTION 'This session is currently unavailable for booking' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.owner_profile_id, p.clinic_id
  INTO v_patient_owner, v_patient_clinic
  FROM public.patients p
  WHERE p.id = p_patient_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Patient profile not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_booking_type = 'online' THEN
    SELECT (u.phone IS NOT NULL AND u.phone_confirmed_at IS NOT NULL)
    INTO v_phone_verified
    FROM auth.users u
    WHERE u.id = v_uid;

    IF NOT COALESCE(v_phone_verified, false) THEN
      RAISE EXCEPTION 'Mobile number must be verified via OTP before booking online'
        USING ERRCODE = '42501';
    END IF;

    IF v_patient_owner IS DISTINCT FROM v_uid AND NOT private.is_super_admin() THEN
      RAISE EXCEPTION 'Not authorized to book for this patient profile'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    -- walk_in or phone booking: must be super_admin or clinic owner
    IF NOT (
      private.is_super_admin()
      OR private.is_clinic_owner(v_clinic_id)
    ) THEN
      RAISE EXCEPTION 'Not authorized to create % bookings for this clinic', p_booking_type
        USING ERRCODE = '42501';
    END IF;

    IF v_patient_clinic IS DISTINCT FROM v_clinic_id
       AND v_patient_owner IS DISTINCT FROM v_uid
       AND NOT private.is_super_admin()
       AND NOT EXISTS (
         SELECT 1
         FROM public.bookings b2
         JOIN public.session_dates sd2 ON sd2.id = b2.session_date_id
         JOIN public.doctor_sessions ds2 ON ds2.id = sd2.session_id
         JOIN public.doctors d2 ON d2.id = ds2.doctor_id
         WHERE b2.patient_id = p_patient_id
           AND d2.clinic_id = v_clinic_id
       ) THEN
      RAISE EXCEPTION 'Patient profile does not belong to this clinic'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (p_session_date_id, 0, 1)
  ON CONFLICT (session_date_id) DO NOTHING;

  SELECT qs.next_token
  INTO v_next_token
  FROM public.queue_states qs
  WHERE qs.session_date_id = p_session_date_id
  FOR UPDATE;

  IF v_next_token > v_token_limit THEN
    RAISE EXCEPTION 'Token limit (%) reached for this session date', v_token_limit
      USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.bookings b
    WHERE b.session_date_id = p_session_date_id
      AND b.patient_id = p_patient_id
      AND b.booking_status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'Patient already has an active booking for this session date'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.bookings (
    session_date_id,
    patient_id,
    token_number,
    booking_type,
    booking_status,
    booked_by_profile_id
  )
  VALUES (
    p_session_date_id,
    p_patient_id,
    v_next_token,
    p_booking_type,
    'booked',
    v_uid
  )
  RETURNING * INTO v_booking;

  UPDATE public.queue_states
  SET next_token = v_next_token + 1,
      updated_at = now()
  WHERE session_date_id = p_session_date_id;

  RETURN v_booking;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_booking(p_booking_id uuid)
RETURNS public.bookings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_booking public.bookings;
  v_clinic_id uuid;
  v_doctor_id uuid;
  v_patient_owner uuid;
  v_is_clinic_actor boolean;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT b.*
  INTO v_booking
  FROM public.bookings b
  WHERE b.id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT p.owner_profile_id
  INTO v_patient_owner
  FROM public.patients p
  WHERE p.id = v_booking.patient_id;

  SELECT d.clinic_id, d.id
  INTO v_clinic_id, v_doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = v_booking.session_date_id;

  v_is_clinic_actor :=
    private.is_super_admin()
    OR private.is_clinic_owner(v_clinic_id)
    OR private.is_doctor_self(v_doctor_id, true);

  IF NOT v_is_clinic_actor AND v_patient_owner IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Not authorized to cancel this booking' USING ERRCODE = '42501';
  END IF;

  IF v_booking.booking_status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Cannot cancel a booking with status "%"', v_booking.booking_status
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT v_is_clinic_actor AND v_booking.booking_status NOT IN ('booked', 'waiting') THEN
    RAISE EXCEPTION 'Patients can only cancel booked or waiting tokens'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.bookings
  SET booking_status = 'cancelled'
  WHERE id = p_booking_id
  RETURNING * INTO v_booking;

  RETURN v_booking;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_booking_status(
  p_booking_id uuid,
  p_new_status text
)
RETURNS public.bookings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_booking public.bookings;
  v_clinic_id uuid;
  v_doctor_id uuid;
  v_is_full_queue_manager boolean;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_new_status NOT IN ('booked', 'waiting', 'consulting', 'completed', 'cancelled', 'skipped') THEN
    RAISE EXCEPTION 'Invalid booking_status: %', p_new_status USING ERRCODE = '22023';
  END IF;

  SELECT b.*
  INTO v_booking
  FROM public.bookings b
  WHERE b.id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT d.clinic_id, d.id
  INTO v_clinic_id, v_doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = v_booking.session_date_id;

  v_is_full_queue_manager :=
    private.is_super_admin()
    OR private.is_clinic_owner(v_clinic_id)
    OR private.is_doctor_self(v_doctor_id, true);

  IF NOT v_is_full_queue_manager THEN
    RAISE EXCEPTION 'Insufficient permissions to change booking status to "%"', p_new_status
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.bookings
  SET booking_status = p_new_status
  WHERE id = p_booking_id
  RETURNING * INTO v_booking;

  IF p_new_status = 'consulting' THEN
    UPDATE public.queue_states
    SET current_token = v_booking.token_number,
        updated_at = now()
    WHERE session_date_id = v_booking.session_date_id;
  END IF;

  RETURN v_booking;
END;
$$;

CREATE OR REPLACE FUNCTION public.call_next_token(p_session_date_id uuid)
RETURNS public.queue_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_clinic_id uuid;
  v_doctor_id uuid;
  v_queue public.queue_states;
  v_next_booking public.bookings;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  SELECT d.clinic_id, d.id
  INTO v_clinic_id, v_doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (
    private.is_super_admin()
    OR private.is_clinic_owner(v_clinic_id)
    OR private.is_doctor_self(v_doctor_id, true)
  ) THEN
    RAISE EXCEPTION 'Insufficient permissions to manage this queue' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (p_session_date_id, 0, 1)
  ON CONFLICT (session_date_id) DO NOTHING;

  SELECT *
  INTO v_queue
  FROM public.queue_states qs
  WHERE qs.session_date_id = p_session_date_id
  FOR UPDATE;

  UPDATE public.bookings
  SET booking_status = 'completed'
  WHERE session_date_id = p_session_date_id
    AND booking_status = 'consulting';

  SELECT b.*
  INTO v_next_booking
  FROM public.bookings b
  WHERE b.session_date_id = p_session_date_id
    AND b.booking_status IN ('waiting', 'booked')
  ORDER BY b.token_number ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No waiting or booked tokens remaining in queue' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.bookings
  SET booking_status = 'consulting'
  WHERE id = v_next_booking.id;

  UPDATE public.queue_states
  SET current_token = v_next_booking.token_number,
      updated_at = now()
  WHERE session_date_id = p_session_date_id
  RETURNING * INTO v_queue;

  RETURN v_queue;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_current_token(
  p_session_date_id uuid,
  p_current_token integer
)
RETURNS public.queue_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_clinic_id uuid;
  v_doctor_id uuid;
  v_queue public.queue_states;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_current_token IS NULL OR p_current_token < 0 THEN
    RAISE EXCEPTION 'current_token must be >= 0' USING ERRCODE = '22023';
  END IF;

  SELECT d.clinic_id, d.id
  INTO v_clinic_id, v_doctor_id
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (
    private.is_super_admin()
    OR private.is_clinic_owner(v_clinic_id)
    OR private.is_doctor_self(v_doctor_id, true)
  ) THEN
    RAISE EXCEPTION 'Insufficient permissions to manage this queue' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.queue_states (session_date_id, current_token, next_token)
  VALUES (p_session_date_id, p_current_token, 1)
  ON CONFLICT (session_date_id) DO UPDATE
    SET current_token = EXCLUDED.current_token,
        updated_at = now()
  RETURNING * INTO v_queue;

  RETURN v_queue;
END;
$$;

-- 6. Drop clinic_staff table and helper function
DROP TABLE IF EXISTS public.clinic_staff CASCADE;
DROP FUNCTION IF EXISTS private.is_clinic_staff(uuid, boolean, boolean);

-- 7. Remove 'receptionist' from profiles role constraint and signup trigger
UPDATE public.profiles SET role = 'user' WHERE role = 'receptionist';

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('user', 'clinic_owner', 'doctor', 'super_admin'));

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

  v_app_role := NEW.raw_app_meta_data ->> 'role';
  IF v_app_role IS NULL OR v_app_role NOT IN ('user', 'clinic_owner', 'doctor', 'super_admin') THEN
    v_app_role := 'user';
  END IF;

  INSERT INTO public.profiles (id, full_name, mobile_number, role)
  VALUES (NEW.id, v_full_name, v_mobile, v_app_role)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

COMMIT;
