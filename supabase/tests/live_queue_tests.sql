-- =============================================================================
-- SQL Test Suite: Live Queue & Realtime Privacy Verification
-- Covers migration 011_patient_live_queue_realtime.sql
-- Safe to run repeatedly: runs all mutations inside a rolled-back subtransaction.
-- =============================================================================

CREATE TEMP TABLE pg_temp.live_queue_test_results (
  seq int,
  test_name text,
  status text,
  detail text
);

DO $$
DECLARE
  v_owner uuid := 'dddddddd-1111-4111-8111-ddddddddddd1';
  v_pat1  uuid := 'dddddddd-2222-4222-8222-ddddddddddd2';
  v_pat2  uuid := 'dddddddd-3333-4333-8333-ddddddddddd3';
  v_missing_booking uuid := 'dddddddd-9999-4999-8999-ddddddddddd9';
  v_clinic uuid;
  v_doctor uuid;
  v_session uuid;
  v_session_date uuid;
  v_patient_rec1 uuid;
  v_patient_rec2 uuid;
  v_pw1 uuid;
  v_pw2 uuid;
  v_pw3 uuid;
  v_pw4 uuid;
  v_pw5 uuid;
  v_b1 uuid;
  v_b2 uuid;
  v_b3 uuid;
  v_b4 uuid;
  v_b5 uuid;
  v_b6 uuid;
  v_b_walkin uuid;
  v_row record;
  v_cnt int;
  v_bool boolean;
  v_log jsonb := '[]'::jsonb;
  v_item jsonb;
  v_seq int := 0;
BEGIN
  -- 1. Static checks on Realtime publication, privileges, and function hardening
  SELECT
    EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'queue_states')
    AND EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'bookings')
  INTO v_bool;
  v_log := v_log || jsonb_build_object(
    'test', '1_realtime_enabled_for_queue_states_and_bookings',
    'status', CASE WHEN v_bool THEN 'PASS' ELSE 'FAIL' END,
    'detail', 'both_in_supabase_realtime=' || v_bool::text
  );

  SELECT
    NOT has_function_privilege('anon', 'public.get_patient_live_queue(uuid)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.get_patient_live_queue(uuid)', 'EXECUTE')
    AND EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'get_patient_live_queue'
        AND p.prosecdef = true AND (p.proconfig @> ARRAY['search_path=""'] OR p.proconfig @> ARRAY['search_path='])
    )
  INTO v_bool;
  v_log := v_log || jsonb_build_object(
    'test', '2_rpc_privileges_and_search_path_hardened',
    'status', CASE WHEN v_bool THEN 'PASS' ELSE 'FAIL' END,
    'detail', 'revoked_from_anon_granted_to_authenticated_empty_search_path=' || v_bool::text
  );

  -- 2. Dynamic rolled-back behavioral tests
  BEGIN
    INSERT INTO auth.users (id, instance_id, aud, role, phone, phone_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES
      (v_owner, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '919300000001', now(), '{}'::jsonb, '{"full_name":"LQ Owner"}'::jsonb, now(), now()),
      (v_pat1,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '919300000002', now(), '{}'::jsonb, '{"full_name":"LQ Patient One"}'::jsonb, now(), now()),
      (v_pat2,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '919300000003', now(), '{}'::jsonb, '{"full_name":"LQ Patient Two"}'::jsonb, now(), now());

    UPDATE public.profiles SET role = 'clinic_owner' WHERE id = v_owner;

    -- Seed clinic, doctor, session, session_date as clinic_owner
    PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.clinics (clinic_name, owner_id, phone_number)
    VALUES ('Live Queue Clinic', v_owner, '+919876500001')
    RETURNING id INTO v_clinic;

    INSERT INTO public.doctors (clinic_id, full_name, specialization)
    VALUES (v_clinic, 'Dr. Meera Iyer', 'Cardiology')
    RETURNING id INTO v_doctor;

    INSERT INTO public.doctor_sessions (doctor_id, session_name, start_time, end_time, token_limit)
    VALUES (v_doctor, 'Morning OPD', '09:00', '13:00', 25)
    RETURNING id INTO v_session;

    INSERT INTO public.session_dates (session_id, session_date, token_limit, is_enabled)
    VALUES (v_session, current_date, 25, true)
    RETURNING id INTO v_session_date;

    INSERT INTO public.patients (clinic_id, owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_clinic, NULL, 'Walkin One', '+919999988881', 'Other')
    RETURNING id INTO v_pw1;
    INSERT INTO public.patients (clinic_id, owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_clinic, NULL, 'Walkin Two', '+919999988882', 'Other')
    RETURNING id INTO v_pw2;
    INSERT INTO public.patients (clinic_id, owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_clinic, NULL, 'Walkin Three', '+919999988883', 'Other')
    RETURNING id INTO v_pw3;
    INSERT INTO public.patients (clinic_id, owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_clinic, NULL, 'Walkin Four', '+919999988884', 'Other')
    RETURNING id INTO v_pw4;
    INSERT INTO public.patients (clinic_id, owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_clinic, NULL, 'Walkin Five', '+919999988885', 'Other')
    RETURNING id INTO v_pw5;

    -- Patient 1 & Patient 2 create their own family patient profiles
    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    INSERT INTO public.patients (owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_pat1, 'Ananya Menon', '+919876511111', 'Female')
    RETURNING id INTO v_patient_rec1;

    PERFORM set_config('request.jwt.claim.sub', v_pat2::text, true);
    INSERT INTO public.patients (owner_profile_id, full_name, mobile_number, gender)
    VALUES (v_pat2, 'Rahul Verma', '+919876522222', 'Male')
    RETURNING id INTO v_patient_rec2;

    -- Create walk-in bookings 1..5 as clinic_owner, then online booking 6 as Patient 1
    PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
    SELECT id INTO v_b1 FROM public.book_token(v_session_date, v_pw1, 'walk_in'); -- will become completed (token 1)
    PERFORM public.update_booking_status(v_b1, 'completed');

    SELECT id INTO v_b2 FROM public.book_token(v_session_date, v_pw2, 'walk_in'); -- will become cancelled (token 2)
    PERFORM public.cancel_booking(v_b2);

    SELECT id INTO v_b3 FROM public.book_token(v_session_date, v_pw3, 'walk_in'); -- will become skipped (token 3)
    PERFORM public.update_booking_status(v_b3, 'skipped');

    SELECT id INTO v_b4 FROM public.book_token(v_session_date, v_pw4, 'walk_in'); -- will become consulting (token 4)
    PERFORM public.update_booking_status(v_b4, 'consulting');

    SELECT id INTO v_b5 FROM public.book_token(v_session_date, v_pw5, 'walk_in'); -- will become waiting (token 5)
    PERFORM public.update_booking_status(v_b5, 'waiting');

    -- Patient 1 books Token 6 online
    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    SELECT id INTO v_b6 FROM public.book_token(v_session_date, v_patient_rec1, 'online'); -- token 6

    -- Patient 2 books Token 7 online
    PERFORM set_config('request.jwt.claim.sub', v_pat2::text, true);
    SELECT id INTO v_b_walkin FROM public.book_token(v_session_date, v_patient_rec2, 'online'); -- token 7

    -- Test 3: Unauthenticated caller blocked
    PERFORM set_config('request.jwt.claim.sub', '', true);
    BEGIN
      PERFORM * FROM public.get_patient_live_queue(v_b6);
      v_log := v_log || jsonb_build_object('test', '3_unauthenticated_blocked', 'status', 'FAIL', 'detail', 'Unauthenticated call succeeded');
    EXCEPTION WHEN insufficient_privilege THEN
      v_log := v_log || jsonb_build_object('test', '3_unauthenticated_blocked', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    -- Test 4: Patient 1 sees own booking, token 6, current_token 4, next_token 8, patients_ahead = 2 (tokens 4 & 5 active; 1,2,3 excluded)
    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    SELECT * INTO v_row FROM public.get_patient_live_queue(v_b6);
    v_log := v_log || jsonb_build_object(
      'test', '4_patient_own_booking_and_active_queue_count',
      'status', CASE
        WHEN v_row.booking_id = v_b6
         AND v_row.token_number = 6
         AND v_row.booking_status = 'booked'
         AND v_row.current_token = 4
         AND v_row.next_token = 8
         AND v_row.patients_ahead = 2
         AND v_row.clinic_name = 'Live Queue Clinic'
         AND v_row.doctor_name = 'Dr. Meera Iyer'
        THEN 'PASS' ELSE 'FAIL' END,
      'detail', format('token=%s status=%s current=%s next=%s ahead=%s',
        v_row.token_number, v_row.booking_status, v_row.current_token, v_row.next_token, v_row.patients_ahead)
    );

    -- Test 5: Clinic owner advances queue (call_next_token -> token 4 completed, token 5 consulting -> patients_ahead drops to 1)
    PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
    PERFORM public.call_next_token(v_session_date);

    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    SELECT * INTO v_row FROM public.get_patient_live_queue(v_b6);
    v_log := v_log || jsonb_build_object(
      'test', '5_queue_advances_patients_ahead_decrements',
      'status', CASE WHEN v_row.current_token = 5 AND v_row.patients_ahead = 1 THEN 'PASS' ELSE 'FAIL' END,
      'detail', format('current=%s ahead=%s', v_row.current_token, v_row.patients_ahead)
    );

    -- Test 6: Token 6 enters consulting -> patients_ahead becomes 0 and booking_status = 'consulting'
    PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
    PERFORM public.call_next_token(v_session_date);

    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    SELECT * INTO v_row FROM public.get_patient_live_queue(v_b6);
    v_log := v_log || jsonb_build_object(
      'test', '6_in_consultation_shows_zero_ahead',
      'status', CASE WHEN v_row.booking_status = 'consulting' AND v_row.current_token = 6 AND v_row.patients_ahead = 0 THEN 'PASS' ELSE 'FAIL' END,
      'detail', format('status=%s current=%s ahead=%s', v_row.booking_status, v_row.current_token, v_row.patients_ahead)
    );

    -- Test 7: Cross-patient access blocked (Patient 2 cannot view Patient 1's booking; Patient 1 cannot view walk-in booking; Owner cannot use patient RPC on Patient 1's booking)
    PERFORM set_config('request.jwt.claim.sub', v_pat2::text, true);
    BEGIN
      PERFORM * FROM public.get_patient_live_queue(v_b6);
      v_log := v_log || jsonb_build_object('test', '7a_cross_patient_access_blocked', 'status', 'FAIL', 'detail', 'Patient 2 viewed Patient 1 booking');
    EXCEPTION WHEN insufficient_privilege THEN
      v_log := v_log || jsonb_build_object('test', '7a_cross_patient_access_blocked', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    BEGIN
      PERFORM * FROM public.get_patient_live_queue(v_b5);
      v_log := v_log || jsonb_build_object('test', '7b_walkin_booking_access_blocked', 'status', 'FAIL', 'detail', 'Patient 1 viewed walk-in booking');
    EXCEPTION WHEN insufficient_privilege THEN
      v_log := v_log || jsonb_build_object('test', '7b_walkin_booking_access_blocked', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
    BEGIN
      PERFORM * FROM public.get_patient_live_queue(v_b6);
      v_log := v_log || jsonb_build_object('test', '7c_owner_blocked_from_other_users_patient_rpc', 'status', 'FAIL', 'detail', 'Owner viewed Patient 1 via patient RPC');
    EXCEPTION WHEN insufficient_privilege THEN
      v_log := v_log || jsonb_build_object('test', '7c_owner_blocked_from_other_users_patient_rpc', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    -- Test 8: Missing / NULL booking_id error handling
    PERFORM set_config('request.jwt.claim.sub', v_pat1::text, true);
    BEGIN
      PERFORM * FROM public.get_patient_live_queue(v_missing_booking);
      v_log := v_log || jsonb_build_object('test', '8a_missing_booking_rejected', 'status', 'FAIL', 'detail', 'Missing booking did not raise');
    EXCEPTION WHEN no_data_found THEN
      v_log := v_log || jsonb_build_object('test', '8a_missing_booking_rejected', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    BEGIN
      PERFORM * FROM public.get_patient_live_queue(NULL);
      v_log := v_log || jsonb_build_object('test', '8b_null_booking_rejected', 'status', 'FAIL', 'detail', 'NULL booking did not raise');
    EXCEPTION WHEN invalid_parameter_value THEN
      v_log := v_log || jsonb_build_object('test', '8b_null_booking_rejected', 'status', 'PASS', 'detail', SQLSTATE || ': ' || SQLERRM);
    END;

    -- Test 9: RLS Privacy checks - Patient 1 cannot read other patients or other bookings directly
    SELECT count(*) INTO v_cnt FROM public.bookings WHERE id <> v_b6;
    v_log := v_log || jsonb_build_object(
      'test', '9a_rls_blocks_other_bookings_for_patient',
      'status', CASE WHEN v_cnt = 0 THEN 'PASS' ELSE 'FAIL' END,
      'detail', 'other_bookings_visible=' || v_cnt
    );

    SELECT count(*) INTO v_cnt FROM public.patients WHERE owner_profile_id IS DISTINCT FROM v_pat1;
    v_log := v_log || jsonb_build_object(
      'test', '9b_rls_blocks_other_patients_pii_for_patient',
      'status', CASE WHEN v_cnt = 0 THEN 'PASS' ELSE 'FAIL' END,
      'detail', 'other_patients_visible=' || v_cnt
    );

    SELECT count(*) INTO v_cnt FROM public.queue_states WHERE session_date_id = v_session_date;
    v_log := v_log || jsonb_build_object(
      'test', '9c_rls_allows_active_queue_state_read_without_pii',
      'status', CASE WHEN v_cnt = 1 THEN 'PASS' ELSE 'FAIL' END,
      'detail', 'visible_queue_states=' || v_cnt
    );

    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'LIVE_QUEUE_TEST_ROLLBACK';
  EXCEPTION
    WHEN SQLSTATE 'P0001' THEN
      NULL;
  END;

  FOR v_item IN SELECT value FROM jsonb_array_elements(v_log)
  LOOP
    v_seq := v_seq + 1;
    INSERT INTO pg_temp.live_queue_test_results(seq, test_name, status, detail)
    VALUES (v_seq, v_item->>'test', v_item->>'status', v_item->>'detail');
  END LOOP;
END $$;

SELECT seq, test_name, status, detail
FROM pg_temp.live_queue_test_results
ORDER BY seq;
