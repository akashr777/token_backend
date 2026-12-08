'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { mapSupabaseAuthError } from '@/lib/auth/errors'
import { normalizeMobileNumber, validateOtpCode } from '@/lib/auth/phone'

interface OtpAuthFormProps {
  mode: 'register' | 'login'
  redirectTo?: string
}

const COUNTRY_CODES = [
  { label: '+91 (IN)', value: '+91' },
  { label: '+971 (AE)', value: '+971' },
  { label: '+1 (US)', value: '+1' },
  { label: '+44 (UK)', value: '+44' },
]

const RESEND_COOLDOWN_SECONDS = 60

function sanitizeNextPath(path?: string): string {
  if (!path || !path.startsWith('/') || path.startsWith('//')) {
    return '/dashboard'
  }
  return path
}

export default function OtpAuthForm({ mode, redirectTo }: OtpAuthFormProps) {
  const router = useRouter()
  const supabase = createClient()

  const [step, setStep] = useState<'phone' | 'otp'>('phone')
  const [fullName, setFullName] = useState('')
  const [countryCode, setCountryCode] = useState('+91')
  const [mobileInput, setMobileInput] = useState('')
  const [normalizedPhone, setNormalizedPhone] = useState('')
  const [otp, setOtp] = useState('')
  const [cooldown, setCooldown] = useState(0)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [infoMsg, setInfoMsg] = useState<string | null>(null)
  const [showRegisterHint, setShowRegisterHint] = useState(false)

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((c) => c - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  async function requestOtp(e?: React.FormEvent) {
    e?.preventDefault()
    setErrorMsg(null)
    setInfoMsg(null)
    setShowRegisterHint(false)

    if (mode === 'register' && step === 'phone' && fullName.trim().length < 2) {
      setErrorMsg('Please enter your full name (at least 2 characters).')
      return
    }

    const phoneCheck = normalizeMobileNumber(mobileInput, countryCode)
    if (!phoneCheck.ok) {
      setErrorMsg(phoneCheck.error)
      return
    }

    setLoading(true)
    try {
      const { error } = await supabase.auth.signInWithOtp({
        phone: phoneCheck.e164,
        options:
          mode === 'register'
            ? {
                shouldCreateUser: true,
                // Role is intentionally never sent from client; DB trigger assigns 'user'.
                data: { full_name: fullName.trim() },
              }
            : {
                shouldCreateUser: false,
              },
      })

      if (error) {
        const mapped = mapSupabaseAuthError(error, 'send_otp')
        setErrorMsg(mapped.message)
        if (mapped.kind === 'user_not_found' && mode === 'login') {
          setShowRegisterHint(true)
        }
        return
      }

      setNormalizedPhone(phoneCheck.e164)
      setStep('otp')
      setOtp('')
      setCooldown(RESEND_COOLDOWN_SECONDS)
      setInfoMsg(`A 6-digit OTP has been sent to ${phoneCheck.e164}.`)
    } finally {
      setLoading(false)
    }
  }

  async function verifyOtp(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg(null)
    setInfoMsg(null)

    const otpCheck = validateOtpCode(otp)
    if (!otpCheck.ok) {
      setErrorMsg(otpCheck.error)
      return
    }

    setLoading(true)
    try {
      const { data, error } = await supabase.auth.verifyOtp({
        phone: normalizedPhone,
        token: otpCheck.token,
        type: 'sms',
      })

      if (error) {
        const mapped = mapSupabaseAuthError(error, 'verify_otp')
        setErrorMsg(mapped.message)
        return
      }

      if (!data.session || !data.user) {
        setErrorMsg('Verification completed without an active session. Please try again.')
        return
      }

      if (redirectTo) {
        router.replace(sanitizeNextPath(redirectTo))
      } else {
        const { data: profile } = await supabase
          .from('profiles')
          .select('role')
          .eq('id', data.user.id)
          .single()

        // Check for approved but unclaimed clinic applications
        // Redirect to /clinic-status if found to allow OTP activation
        const { data: applications, error: appsError } = await supabase
          .from('clinic_applications')
          .select('id, status, claimed_clinic_id')
          .eq('applicant_user_id', data.user.id)
          .eq('status', 'approved')
          .is('claimed_clinic_id', null)
          .limit(1)

        const hasUnclaimedApprovedApp =
          !appsError && Array.isArray(applications) && applications.length > 0

        if (hasUnclaimedApprovedApp) {
          router.replace('/clinic-status')
        } else if (profile?.role === 'super_admin') {
          router.replace('/super-admin')
        } else {
          router.replace('/dashboard')
        }
      }
      router.refresh()
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="card">
      <h1 className="title">
        {mode === 'register' ? 'Create Account' : 'Sign In with Mobile OTP'}
      </h1>
      <p className="subtitle">
        {mode === 'register'
          ? 'Verify your mobile number via SMS OTP to create your patient account.'
          : 'Enter your registered mobile number to receive a one-time verification code.'}
      </p>

      {errorMsg && (
        <div className="alert alert-error" role="alert">
          {errorMsg}
          {showRegisterHint && (
            <div style={{ marginTop: 8 }}>
              <Link href="/register">Go to Registration &rarr;</Link>
            </div>
          )}
        </div>
      )}

      {infoMsg && (
        <div className="alert alert-success" role="status">
          {infoMsg}
        </div>
      )}

      {step === 'phone' ? (
        <form onSubmit={requestOtp} noValidate>
          {mode === 'register' && (
            <div className="form-group">
              <label className="label" htmlFor="full_name">
                Full Name
              </label>
              <input
                id="full_name"
                name="full_name"
                type="text"
                className="input"
                placeholder="e.g. Ananya Menon"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
                autoComplete="name"
              />
            </div>
          )}

          <div className="form-group">
            <label className="label" htmlFor="mobile_number">
              Mobile Number
            </label>
            <div className="phone-row">
              <select
                aria-label="Country code"
                className="select"
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value)}
              >
                {COUNTRY_CODES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
              <input
                id="mobile_number"
                name="mobile_number"
                type="tel"
                className="input"
                placeholder="9876543210 or +919876543210"
                value={mobileInput}
                onChange={(e) => setMobileInput(e.target.value)}
                required
                autoComplete="tel"
              />
            </div>
          </div>

          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Sending OTP...' : 'Send OTP'}
          </button>
        </form>
      ) : (
        <form onSubmit={verifyOtp} noValidate>
          <div className="form-group">
            <label className="label" htmlFor="otp_code">
              6-Digit OTP for {normalizedPhone}
            </label>
            <input
              id="otp_code"
              name="otp_code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              className="input"
              placeholder="Enter 6-digit code"
              value={otp}
              onChange={(e) => setOtp(e.target.value)}
              required
              autoComplete="one-time-code"
            />
          </div>

          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading
              ? 'Verifying...'
              : mode === 'register'
                ? 'Verify & Create Account'
                : 'Verify & Sign In'}
          </button>

          <div className="actions-row">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={loading || cooldown > 0}
              onClick={() => requestOtp()}
            >
              {cooldown > 0 ? `Resend OTP in ${cooldown}s` : 'Resend OTP'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={loading}
              onClick={() => {
                setStep('phone')
                setOtp('')
                setErrorMsg(null)
                setInfoMsg(null)
              }}
            >
              Change Number
            </button>
          </div>
        </form>
      )}

      <p style={{ marginTop: 20, marginBottom: 0, fontSize: '0.9rem', color: 'var(--muted)' }}>
        {mode === 'register' ? (
          <>
            Already have an account? <Link href="/login">Sign in</Link>
          </>
        ) : (
          <>
            New patient? <Link href="/register">Register with mobile OTP</Link>
          </>
        )}
      </p>
    </div>
  )
}
