-- Preserve clinic and patient history while allowing Super Admins to retire
-- an approved clinic application. No clinical rows are deleted by this RPC.
BEGIN;

ALTER TABLE public.clinics
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

ALTER TABLE public.clinic_applications
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Prevent application clients from bypassing the audited RPC with direct DELETE.
DROP POLICY IF EXISTS "Clinics: super admin or owner can delete" ON public.clinics;
REVOKE DELETE ON public.clinics FROM authenticated, anon;

CREATE TABLE IF NOT EXISTS public.clinic_admin_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  clinic_id uuid,
  application_id uuid,
  clinic_name text NOT NULL,
  action text NOT NULL CHECK (action IN ('deactivated', 'archived')),
  actor_profile_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  acted_at timestamptz NOT NULL DEFAULT now(),
  related_record_counts jsonb NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE public.clinic_admin_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.clinic_admin_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.clinic_admin_audit_log TO service_role;

CREATE OR REPLACE FUNCTION public.archive_approved_clinic_application(
  p_record_id uuid,
  p_record_type text,
  p_confirmation_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clinic public.clinics;
  v_app public.clinic_applications;
  v_name text;
  v_clinic_id uuid;
  v_counts jsonb;
  v_action text := 'archived';
BEGIN
  IF v_uid IS NULL OR NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can archive approved clinics.' USING ERRCODE = '42501';
  END IF;
  IF p_record_type NOT IN ('application', 'clinic') THEN
    RAISE EXCEPTION 'Invalid record type.' USING ERRCODE = '22023';
  END IF;

  IF p_record_type = 'application' THEN
    SELECT * INTO v_app FROM public.clinic_applications WHERE id = p_record_id AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND OR v_app.status <> 'approved' THEN
      RAISE EXCEPTION 'Approved clinic application not found.' USING ERRCODE = 'P0002';
    END IF;
    v_name := v_app.clinic_name;
    v_clinic_id := v_app.claimed_clinic_id;
  ELSE
    SELECT * INTO v_clinic FROM public.clinics WHERE id = p_record_id AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND OR v_clinic.approval_status <> 'approved' THEN
      RAISE EXCEPTION 'Approved clinic not found.' USING ERRCODE = 'P0002';
    END IF;
    v_name := v_clinic.clinic_name;
    v_clinic_id := v_clinic.id;
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(p_confirmation_name, ''))) <>
     pg_catalog.lower(pg_catalog.btrim(v_name)) THEN
    RAISE EXCEPTION 'Clinic name confirmation did not match.' USING ERRCODE = '22023';
  END IF;

  v_counts := pg_catalog.jsonb_build_object(
    'doctors', CASE WHEN v_clinic_id IS NULL THEN 0 ELSE (SELECT count(*) FROM public.doctors d WHERE d.clinic_id = v_clinic_id) END,
    'sessions', CASE WHEN v_clinic_id IS NULL THEN 0 ELSE (SELECT count(*) FROM public.doctor_sessions s JOIN public.doctors d ON d.id = s.doctor_id WHERE d.clinic_id = v_clinic_id) END,
    'patients', CASE WHEN v_clinic_id IS NULL THEN 0 ELSE (SELECT count(*) FROM public.patients p WHERE p.clinic_id = v_clinic_id) END,
    'bookings', CASE WHEN v_clinic_id IS NULL THEN 0 ELSE (
      SELECT count(DISTINCT b.id) FROM public.bookings b
      LEFT JOIN public.patients p ON p.id = b.patient_id
      LEFT JOIN public.session_dates sd ON sd.id = b.session_date_id
      LEFT JOIN public.doctor_sessions s ON s.id = sd.session_id
      LEFT JOIN public.doctors d ON d.id = s.doctor_id
      WHERE p.clinic_id = v_clinic_id OR d.clinic_id = v_clinic_id
    ) END,
    'staff', 0
  );

  IF v_clinic_id IS NOT NULL THEN
    UPDATE public.clinics SET is_active = false, deleted_at = now() WHERE id = v_clinic_id;
    UPDATE public.clinic_applications SET archived_at = now(), updated_at = now()
      WHERE claimed_clinic_id = v_clinic_id;
  ELSE
    UPDATE public.clinic_applications SET archived_at = now(), updated_at = now()
      WHERE id = p_record_id;
  END IF;

  INSERT INTO public.clinic_admin_audit_log
    (clinic_id, application_id, clinic_name, action, actor_profile_id, related_record_counts)
  VALUES
    (v_clinic_id, CASE WHEN p_record_type = 'application' THEN p_record_id ELSE NULL END,
     v_name, v_action, v_uid, v_counts);

  RETURN pg_catalog.jsonb_build_object(
    'clinic_id', v_clinic_id, 'application_id',
    CASE WHEN p_record_type = 'application' THEN p_record_id ELSE NULL END,
    'clinic_name', v_name, 'action', v_action, 'related_record_counts', v_counts
  );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_approved_clinic_application(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archive_approved_clinic_application(uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.deactivate_approved_clinic(p_clinic_id uuid)
RETURNS public.clinics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clinic public.clinics;
BEGIN
  IF v_uid IS NULL OR NOT (SELECT private.is_super_admin()) THEN
    RAISE EXCEPTION 'Only super_admin can deactivate clinics.' USING ERRCODE = '42501';
  END IF;
  UPDATE public.clinics SET is_active = false WHERE id = p_clinic_id AND approval_status = 'approved' AND deleted_at IS NULL
    RETURNING * INTO v_clinic;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approved clinic not found.' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.clinic_admin_audit_log (clinic_id, clinic_name, action, actor_profile_id)
  VALUES (v_clinic.id, v_clinic.clinic_name, 'deactivated', v_uid);
  RETURN v_clinic;
END;
$$;

REVOKE ALL ON FUNCTION public.deactivate_approved_clinic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deactivate_approved_clinic(uuid) TO authenticated;

COMMIT;
