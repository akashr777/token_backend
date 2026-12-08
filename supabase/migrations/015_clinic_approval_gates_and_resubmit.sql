-- =============================================================================
-- Migration: 015_clinic_approval_gates_and_resubmit.sql
-- Purpose:
--   1. Enforce clinic approval gating (approval_status = 'approved' AND
--      is_active = true) on clinic owner mutations for doctors, doctor_sessions,
--      and session_dates, as well as public.book_token().
--   2. Add secure public.resubmit_clinic_application() RPC so clinic owners
--      whose clinic was rejected can update details and resubmit back to
--      approval_status = 'pending' (is_active = false, rejection_reason = NULL).
--
-- Security:
--   - Only super_admin can approve or reject clinics (013).
--   - Clinic owners cannot modify approval_status, is_active, or rejection_reason
--     via direct table UPDATE (014).
--   - Pending/rejected clinic owners cannot add/edit doctors, configure sessions,
--     or accept bookings until approved.
-- =============================================================================

BEGIN;

-- 1. Helper: true only when caller owns the clinic AND it is approved + active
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
    WHERE c.id = p_clinic_id
      AND c.owner_id = (SELECT auth.uid())
      AND c.approval_status = 'approved'
      AND c.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION private.is_approved_clinic_owner(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_approved_clinic_owner(uuid) TO authenticated, service_role;

-- 2. Require clinic approval before clinic owners can add/update/delete doctors
DROP POLICY IF EXISTS "Doctors: clinic owners and super admin can add" ON public.doctors;
CREATE POLICY "Doctors: clinic owners and super admin can add"
  ON public.doctors FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(clinic_id))
  );

DROP POLICY IF EXISTS "Doctors: clinic owners and super admin can update" ON public.doctors;
CREATE POLICY "Doctors: clinic owners and super admin can update"
  ON public.doctors FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(clinic_id))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(clinic_id))
  );

DROP POLICY IF EXISTS "Doctors: clinic owners and super admin can delete" ON public.doctors;
CREATE POLICY "Doctors: clinic owners and super admin can delete"
  ON public.doctors FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(clinic_id))
  );

-- 3. Require clinic approval before clinic owners can configure sessions
DROP POLICY IF EXISTS "Doctor sessions: clinic owners and super admin can create" ON public.doctor_sessions;
CREATE POLICY "Doctor sessions: clinic owners and super admin can create"
  ON public.doctor_sessions FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

DROP POLICY IF EXISTS "Doctor sessions: clinic owners and super admin can update" ON public.doctor_sessions;
CREATE POLICY "Doctor sessions: clinic owners and super admin can update"
  ON public.doctor_sessions FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

DROP POLICY IF EXISTS "Doctor sessions: clinic owners and super admin can delete" ON public.doctor_sessions;
CREATE POLICY "Doctor sessions: clinic owners and super admin can delete"
  ON public.doctor_sessions FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_doctor_clinic_id(doctor_id)))
  );

-- 4. Require clinic approval before clinic owners can configure session_dates
DROP POLICY IF EXISTS "Session dates: clinic owners and super admin can create" ON public.session_dates;
CREATE POLICY "Session dates: clinic owners and super admin can create"
  ON public.session_dates FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_session_clinic_id(session_id)))
  );

DROP POLICY IF EXISTS "Session dates: clinic owners and super admin can update" ON public.session_dates;
CREATE POLICY "Session dates: clinic owners and super admin can update"
  ON public.session_dates FOR UPDATE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_session_clinic_id(session_id)))
  )
  WITH CHECK (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_session_clinic_id(session_id)))
  );

DROP POLICY IF EXISTS "Session dates: clinic owners and super admin can delete" ON public.session_dates;
CREATE POLICY "Session dates: clinic owners and super admin can delete"
  ON public.session_dates FOR DELETE
  TO authenticated
  USING (
    (SELECT private.is_super_admin())
    OR (SELECT private.is_approved_clinic_owner(private.get_session_clinic_id(session_id)))
  );

-- 5. Ensure public.book_token enforces c.approval_status = 'approved'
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
  v_clinic_approved boolean;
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
    c.is_active,
    (c.approval_status = 'approved')
  INTO
    v_clinic_id,
    v_token_limit,
    v_is_enabled,
    v_session_active,
    v_doctor_active,
    v_clinic_active,
    v_clinic_approved
  FROM public.session_dates sd
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  WHERE sd.id = p_session_date_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session date not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT (
    COALESCE(v_is_enabled, false)
    AND COALESCE(v_session_active, false)
    AND COALESCE(v_doctor_active, false)
    AND COALESCE(v_clinic_active, false)
    AND COALESCE(v_clinic_approved, false)
  ) THEN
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
    IF NOT (
      private.is_super_admin()
      OR private.is_approved_clinic_owner(v_clinic_id)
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

-- 6. Secure resubmission RPC for rejected clinic applications
CREATE OR REPLACE FUNCTION public.resubmit_clinic_application(
  p_clinic_id uuid,
  p_clinic_name text DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_email text DEFAULT NULL,
  p_address text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_state text DEFAULT NULL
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
    RAISE EXCEPTION 'Only the clinic owner can resubmit this application.'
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
      email = v_email,
      address = v_address,
      city = v_city,
      state = v_state,
      approval_status = 'pending',
      is_active = false,
      rejection_reason = NULL
  WHERE id = p_clinic_id
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.resubmit_clinic_application(uuid, text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resubmit_clinic_application(uuid, text, text, text, text, text, text) TO authenticated, service_role;

COMMIT;
