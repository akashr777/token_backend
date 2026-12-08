-- =============================================================================
-- Migration: 011_patient_live_queue_realtime.sql
-- Purpose:
--   1. Enable Supabase Realtime (supabase_realtime publication) for
--      public.queue_states and public.bookings (protected by existing SELECT RLS).
--   2. Add partial index for fast active patients_ahead counting.
--   3. Create secure RPC public.get_patient_live_queue(p_booking_id uuid) that:
--      - Requires an authenticated caller (auth.uid() IS NOT NULL).
--      - Verifies booking ownership via patients.owner_profile_id = auth.uid().
--      - Returns only the authenticated patient's booking details, token_number,
--        booking_status, current_token, next_token, and patients_ahead.
--      - Computes patients_ahead from active bookings only ('booked', 'waiting',
--        'consulting'), excluding 'completed', 'cancelled', and 'skipped'.
--      - Never exposes any other patient's ID, name, mobile number, or PII.
--
-- Depends on: 001..010 migrations
-- =============================================================================

BEGIN;

-- 1. Enable Supabase Realtime publication on public.queue_states and public.bookings
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'queue_states'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.queue_states;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'bookings'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.bookings;
  END IF;
END $$;

-- 2. Partial index for counting active bookings ahead in a session_date
CREATE INDEX IF NOT EXISTS idx_bookings_active_queue_count
  ON public.bookings (session_date_id, token_number)
  WHERE booking_status IN ('booked', 'waiting', 'consulting');

-- 3. Secure patient live queue RPC (strictly scoped by patients.owner_profile_id = auth.uid())
CREATE OR REPLACE FUNCTION public.get_patient_live_queue(p_booking_id uuid)
RETURNS TABLE (
  booking_id uuid,
  patient_id uuid,
  patient_name text,
  session_date_id uuid,
  session_date date,
  session_name text,
  start_time time,
  end_time time,
  doctor_id uuid,
  doctor_name text,
  doctor_specialization text,
  clinic_id uuid,
  clinic_name text,
  token_number integer,
  booking_type text,
  booking_status text,
  booked_at timestamptz,
  current_token integer,
  next_token integer,
  patients_ahead integer,
  queue_updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_owner_profile_id uuid;
BEGIN
  v_uid := (SELECT auth.uid());
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF p_booking_id IS NULL THEN
    RAISE EXCEPTION 'booking_id is required'
      USING ERRCODE = '22023';
  END IF;

  SELECT p.owner_profile_id
  INTO v_owner_profile_id
  FROM public.bookings b
  JOIN public.patients p ON p.id = b.patient_id
  WHERE b.id = p_booking_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_owner_profile_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Not authorized to view this booking'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    b.id AS booking_id,
    p.id AS patient_id,
    p.full_name AS patient_name,
    b.session_date_id,
    sd.session_date,
    ds.session_name,
    ds.start_time,
    ds.end_time,
    d.id AS doctor_id,
    d.full_name AS doctor_name,
    d.specialization AS doctor_specialization,
    c.id AS clinic_id,
    c.clinic_name,
    b.token_number,
    b.booking_type,
    b.booking_status,
    b.booked_at,
    COALESCE(qs.current_token, 0)::integer AS current_token,
    COALESCE(qs.next_token, 1)::integer AS next_token,
    CASE
      WHEN b.booking_status IN ('booked', 'waiting') THEN
        (
          SELECT count(*)::integer
          FROM public.bookings b2
          WHERE b2.session_date_id = b.session_date_id
            AND b2.token_number < b.token_number
            AND b2.booking_status IN ('booked', 'waiting', 'consulting')
        )
      ELSE 0
    END AS patients_ahead,
    qs.updated_at AS queue_updated_at
  FROM public.bookings b
  JOIN public.patients p ON p.id = b.patient_id
  JOIN public.session_dates sd ON sd.id = b.session_date_id
  JOIN public.doctor_sessions ds ON ds.id = sd.session_id
  JOIN public.doctors d ON d.id = ds.doctor_id
  JOIN public.clinics c ON c.id = d.clinic_id
  LEFT JOIN public.queue_states qs ON qs.session_date_id = b.session_date_id
  WHERE b.id = p_booking_id
    AND p.owner_profile_id = v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.get_patient_live_queue(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_patient_live_queue(uuid) TO authenticated, service_role;

COMMIT;
