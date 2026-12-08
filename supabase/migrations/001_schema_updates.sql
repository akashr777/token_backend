-- =============================================================================
-- Migration: 001_schema_updates.sql
-- Purpose:
--   1. Create private schema for internal SECURITY DEFINER helpers.
--   2. Constrain profiles.role with valid application roles.
--   3. Link doctors to login accounts (profile_id) allowing one doctor login to
--      work across multiple clinics, plus queue permission flag.
--   4. Link patients to owner_profile_id (family profiles under one mobile
--      account) and optional clinic_id (walk-in/phone patients).
--   5. Link bookings to booked_by_profile_id and prevent duplicate active
--      bookings for the same patient on the same session_date.
--   6. Add queue_states sanity checks and all missing FK / RLS indexes.
--
-- Safety:
--   - Purely additive; preserves all existing tables and rows.
--   - Does NOT execute anything against auth.users or delete data.
-- =============================================================================

BEGIN;

-- 1. Private schema for internal RLS/trigger functions (not exposed via Data API)
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;

-- 2. Profiles: constrain valid roles (preserving default 'user')
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_role_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_role_check
      CHECK (role IN ('user', 'clinic_owner', 'doctor', 'receptionist', 'super_admin'));
  END IF;
END $$;

-- 3. Doctors: link to login account (supports one doctor across multiple clinics)
ALTER TABLE public.doctors
  ADD COLUMN IF NOT EXISTS profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS can_manage_queue boolean NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'doctors_clinic_id_profile_id_key'
      AND conrelid = 'public.doctors'::regclass
  ) THEN
    -- Allows multiple NULL profile_id rows (unlinked doctors) while preventing
    -- the same doctor login from being added twice to the same clinic.
    ALTER TABLE public.doctors
      ADD CONSTRAINT doctors_clinic_id_profile_id_key
      UNIQUE (clinic_id, profile_id);
  END IF;
END $$;

-- 4. Patients: support multi-profile ownership under one mobile account + clinic walk-ins
-- Note: patients.mobile_number intentionally stays non-unique so multiple family
-- profiles under one mobile account can share a mobile number.
ALTER TABLE public.patients
  ADD COLUMN IF NOT EXISTS owner_profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS clinic_id uuid REFERENCES public.clinics(id) ON DELETE SET NULL;

-- 5. Bookings: track who created the booking & block duplicate active bookings
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS booked_by_profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_active_patient_session
  ON public.bookings (session_date_id, patient_id)
  WHERE booking_status <> 'cancelled';

-- 6. Queue states: enforce non-negative token counters
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'queue_states_tokens_check'
      AND conrelid = 'public.queue_states'::regclass
  ) THEN
    ALTER TABLE public.queue_states
      ADD CONSTRAINT queue_states_tokens_check
      CHECK (current_token >= 0 AND next_token >= 1);
  END IF;
END $$;

-- 7. Missing foreign key & RLS performance indexes
CREATE INDEX IF NOT EXISTS idx_clinics_owner_id
  ON public.clinics (owner_id);

CREATE INDEX IF NOT EXISTS idx_clinics_active
  ON public.clinics (is_active)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_doctors_clinic_id
  ON public.doctors (clinic_id);

CREATE INDEX IF NOT EXISTS idx_doctors_profile_id
  ON public.doctors (profile_id)
  WHERE profile_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_doctor_sessions_doctor_id
  ON public.doctor_sessions (doctor_id);

CREATE INDEX IF NOT EXISTS idx_session_dates_enabled_date
  ON public.session_dates (session_date, session_id)
  WHERE is_enabled = true;

CREATE INDEX IF NOT EXISTS idx_patients_owner_profile_id
  ON public.patients (owner_profile_id)
  WHERE owner_profile_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_patients_clinic_id
  ON public.patients (clinic_id)
  WHERE clinic_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bookings_booked_by
  ON public.bookings (booked_by_profile_id)
  WHERE booked_by_profile_id IS NOT NULL;

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP INDEX IF EXISTS public.idx_bookings_booked_by;
--   DROP INDEX IF EXISTS public.idx_patients_clinic_id;
--   DROP INDEX IF EXISTS public.idx_patients_owner_profile_id;
--   DROP INDEX IF EXISTS public.idx_session_dates_enabled_date;
--   DROP INDEX IF EXISTS public.idx_doctor_sessions_doctor_id;
--   DROP INDEX IF EXISTS public.idx_doctors_profile_id;
--   DROP INDEX IF EXISTS public.idx_doctors_clinic_id;
--   DROP INDEX IF EXISTS public.idx_clinics_active;
--   DROP INDEX IF EXISTS public.idx_clinics_owner_id;
--   DROP INDEX IF EXISTS public.idx_bookings_active_patient_session;
--   ALTER TABLE public.queue_states DROP CONSTRAINT IF EXISTS queue_states_tokens_check;
--   ALTER TABLE public.bookings DROP COLUMN IF EXISTS booked_by_profile_id;
--   ALTER TABLE public.patients DROP COLUMN IF EXISTS clinic_id, DROP COLUMN IF EXISTS owner_profile_id;
--   ALTER TABLE public.doctors DROP CONSTRAINT IF EXISTS doctors_clinic_id_profile_id_key;
--   ALTER TABLE public.doctors DROP COLUMN IF EXISTS can_manage_queue, DROP COLUMN IF EXISTS profile_id;
--   ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
-- =============================================================================
