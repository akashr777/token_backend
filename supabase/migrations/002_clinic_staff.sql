-- =============================================================================
-- Migration: 002_clinic_staff.sql
-- Purpose:
--   Create public.clinic_staff so clinic owners can assign multiple
--   receptionists (with separate login accounts) to their clinics and control
--   walk-in/phone booking and live queue permissions per staff member.
--
-- Depends on: 001_schema_updates.sql
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.clinic_staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  staff_role text NOT NULL DEFAULT 'receptionist'
    CONSTRAINT clinic_staff_role_check CHECK (staff_role IN ('receptionist')),
  can_create_bookings boolean NOT NULL DEFAULT true,
  can_manage_queue boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT clinic_staff_clinic_id_profile_id_key UNIQUE (clinic_id, profile_id)
);

ALTER TABLE public.clinic_staff ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_clinic_staff_clinic_id
  ON public.clinic_staff (clinic_id);

CREATE INDEX IF NOT EXISTS idx_clinic_staff_profile_id
  ON public.clinic_staff (profile_id);

CREATE INDEX IF NOT EXISTS idx_clinic_staff_active_lookup
  ON public.clinic_staff (profile_id, clinic_id)
  WHERE is_active = true;

COMMIT;

-- =============================================================================
-- Reversible Rollback Reference (Manual Use Only):
--   DROP TABLE IF EXISTS public.clinic_staff;
-- =============================================================================
