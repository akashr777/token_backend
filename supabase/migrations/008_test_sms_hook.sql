-- =============================================================================
-- Migration: 008_test_sms_hook.sql
-- Purpose:
--   Provide a safe, Twilio-free Send SMS Postgres Auth Hook for hosted
--   testing alongside Supabase's built-in "Test Phone Numbers and OTPs".
--
-- How it works:
--   - In Supabase Dashboard -> Authentication -> Hooks -> Send SMS, select
--     public.send_sms_test_hook (Postgres function).
--   - In Authentication -> Sign In / Providers -> Phone, enable Phone Auth and
--     add Test Phone Numbers (e.g. 919876543210=123456) + expiry date.
--   - For configured Test Phone Numbers, Supabase Auth skips this hook and
--     verifies the configured test OTP directly.
--   - For any other phone number, this hook rejects SMS dispatch cleanly
--     without storing or leaking OTPs.
--
-- Security:
--   - Runs as SECURITY INVOKER (no elevated privileges).
--   - Strictly executable ONLY by supabase_auth_admin (revoked from PUBLIC,
--     anon, and authenticated).
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.send_sms_test_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RETURN jsonb_build_object(
    'error',
    jsonb_build_object(
      'http_code', 400,
      'message', 'SMS delivery is disabled in test mode. Use a configured Supabase test phone number.'
    )
  );
END;
$$;

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;

REVOKE ALL ON FUNCTION public.send_sms_test_hook(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_sms_test_hook(jsonb) TO supabase_auth_admin;

COMMIT;
