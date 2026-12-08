-- =============================================================================
-- Migration: 006_queue_functions.sql
-- Purpose:
--   Permission-enforced live queue management functions for clinic owners,
--   doctors (with can_manage_queue = true for their own sessions),
--   receptionists (with clinic_staff.can_manage_queue / can_create_bookings),
--   and super admins:
--     1. public.update_booking_status(booking_id, new_status)
--     2. public.call_next_token(session_date_id)
--     3. public.set_current_token(session_date_id, current_token)
--
-- Depends on: 001_schema_updates.sql, 002_clinic_staff.sql,
--             003_auth_triggers.sql, 004_security_policies.sql
-- =============================================================================

BEGIN;

-- 1. Update booking status with role & permission enforcement + queue sync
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
  v_is_reception_checkin boolean;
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
    OR private.is_doctor_self(v_doctor_id, true)
    OR private.is_clinic_staff(v_clinic_id, false, true);

  v_is_reception_checkin :=
    private.is_clinic_staff(v_clinic_id, true, false);

  IF v_is_full_queue_manager THEN
    NULL; -- Allowed for all valid queue transitions
  ELSIF v_is_reception_checkin AND p_new_status IN ('waiting', 'cancelled') THEN
    -- Receptionists without queue permission can still check in or cancel
    NULL;
  ELSE
    RAISE EXCEPTION 'Insufficient permissions to change booking status to "%"', p_new_status
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.bookings
  SET booking_status = p_new_status
  WHERE id = p_booking_id
  RETURNING * INTO v_booking;

  -- Keep live queue current_token synced when a token enters consultation
  IF p_new_status = 'consulting' THEN
    UPDATE public.queue_states
    SET current_token = v_booking.token_number,
        updated_at = now()
    WHERE session_date_id = v_booking.session_date_id;
  END IF;

  RETURN v_booking;
END;
$$;

-- 2. Atomically complete current consulting token (if any) and call the next token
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
    OR private.is_clinic_staff(v_clinic_id, false, true)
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

  -- Complete any currently consulting booking(s) for this session_date
  UPDATE public.bookings
  SET booking_status = 'completed'
  WHERE session_date_id = p_session_date_id
    AND booking_status = 'consulting';

  -- Pick the lowest token_number waiting or booked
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

-- 3. Manually adjust current_token (for corrections or resets)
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
    OR private.is_clinic_staff(v_clinic_id, false, true)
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

REVOKE ALL ON FUNCTION public.update_booking_status(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_booking_status(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.call_next_token(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.call_next_token(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.set_current_token(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_current_token(uuid, integer) TO authenticated, service_role;

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP FUNCTION IF EXISTS public.set_current_token(uuid, integer);
--   DROP FUNCTION IF EXISTS public.call_next_token(uuid);
--   DROP FUNCTION IF EXISTS public.update_booking_status(uuid, text);
-- =============================================================================
