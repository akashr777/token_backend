export type AuthErrorKind =
  | 'expired_otp'
  | 'invalid_otp'
  | 'invalid_or_expired_otp'
  | 'user_not_found'
  | 'rate_limited'
  | 'provider_disabled'
  | 'invalid_phone'
  | 'network'
  | 'unknown'

export interface AuthErrorLike {
  message?: string | null
  code?: string | null
  status?: number | null
}

export interface MappedAuthError {
  kind: AuthErrorKind
  message: string
}

export function mapSupabaseAuthError(
  error: AuthErrorLike | null | undefined,
  context: 'send_otp' | 'verify_otp' | 'session' | 'profile' = 'verify_otp'
): MappedAuthError {
  if (!error) {
    return { kind: 'unknown', message: 'An unexpected authentication error occurred.' }
  }

  const code = (error.code ?? '').toLowerCase()
  const rawMessage = error.message ?? ''
  const msg = rawMessage.toLowerCase()
  const status = error.status ?? 0

  if (msg.includes('sms delivery is disabled in test mode')) {
    return {
      kind: 'unknown',
      message: rawMessage,
    }
  }

  if (
    code === 'phone_provider_disabled' ||
    msg.includes('unsupported phone provider') ||
    (msg.includes('phone') && msg.includes('disabled'))
  ) {
    return {
      kind: 'provider_disabled',
      message:
        'Phone OTP login is currently disabled on the Supabase project. Enable Phone Auth and configure an SMS provider (or Test OTP numbers) in Supabase Auth settings.',
    }
  }

  if (
    status === 429 ||
    code === 'over_sms_send_rate_limit' ||
    code === 'over_request_rate_limit' ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('once every')
  ) {
    return {
      kind: 'rate_limited',
      message: 'Too many OTP requests. Please wait a minute before trying again.',
    }
  }

  if (
    code === 'otp_disabled' ||
    code === 'user_not_found' ||
    msg.includes('signups not allowed for otp') ||
    msg.includes('user not found')
  ) {
    return {
      kind: 'user_not_found',
      message: 'No account is registered with this mobile number. Please register first.',
    }
  }

  if (context === 'verify_otp') {
    const mentionsExpired = code === 'otp_expired' || msg.includes('expired')
    const mentionsInvalid =
      code === 'invalid_otp' ||
      code === 'invalid_credentials' ||
      msg.includes('invalid')

    if (mentionsExpired && mentionsInvalid) {
      return {
        kind: 'invalid_or_expired_otp',
        message:
          'This OTP is invalid or has expired. Please check the 6-digit code or request a new OTP.',
      }
    }
    if (mentionsExpired) {
      return {
        kind: 'expired_otp',
        message: 'Your OTP has expired. Please request a new code.',
      }
    }
    if (mentionsInvalid) {
      return {
        kind: 'invalid_otp',
        message: 'Invalid OTP code. Please double-check the 6-digit code and try again.',
      }
    }
  }

  if (code === 'validation_failed' && msg.includes('phone')) {
    return {
      kind: 'invalid_phone',
      message: 'Invalid mobile number format. Include your country code (e.g. +919876543210).',
    }
  }

  if (msg.includes('fetch') || msg.includes('network')) {
    return {
      kind: 'network',
      message: 'Network error communicating with authentication server. Please try again.',
    }
  }

  return {
    kind: 'unknown',
    message: rawMessage || 'Authentication failed. Please try again.',
  }
}
