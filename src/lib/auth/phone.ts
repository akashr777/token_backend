export type PhoneValidationResult =
  | { ok: true; e164: string }
  | { ok: false; error: string }

export type OtpValidationResult =
  | { ok: true; token: string }
  | { ok: false; error: string }

const E164_REGEX = /^\+[1-9]\d{7,14}$/
const OTP_SIX_DIGITS_REGEX = /^\d{6}$/

export function normalizeMobileNumber(
  rawPhone: string,
  defaultCountryCode = '+91'
): PhoneValidationResult {
  const trimmed = rawPhone.trim()
  if (!trimmed) {
    return { ok: false, error: 'Please enter your mobile number.' }
  }

  let cleaned = trimmed.replace(/[\s\-().]/g, '')

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`
  }

  if (!cleaned.startsWith('+')) {
    const cc = defaultCountryCode.startsWith('+')
      ? defaultCountryCode
      : `+${defaultCountryCode}`

    if (/^\d{10}$/.test(cleaned)) {
      cleaned = `${cc}${cleaned}`
    } else if (/^\d{11,15}$/.test(cleaned)) {
      cleaned = `+${cleaned}`
    } else {
      return {
        ok: false,
        error: 'Enter a valid mobile number (e.g. 10-digit number or +919876543210).',
      }
    }
  }

  if (!E164_REGEX.test(cleaned)) {
    return {
      ok: false,
      error: 'Mobile number must be a valid international E.164 number (e.g. +919876543210).',
    }
  }

  return { ok: true, e164: cleaned }
}

export function validateOtpCode(rawOtp: string): OtpValidationResult {
  const token = rawOtp.replace(/\s+/g, '')
  if (!token) {
    return { ok: false, error: 'Please enter the 6-digit OTP code.' }
  }
  if (!OTP_SIX_DIGITS_REGEX.test(token)) {
    return { ok: false, error: 'OTP must be a 6-digit numeric code.' }
  }
  return { ok: true, token }
}
