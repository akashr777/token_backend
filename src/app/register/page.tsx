import OtpAuthForm from '@/components/auth/otp-auth-form'

export const dynamic = 'force-dynamic'

export default function RegisterPage() {
  return <OtpAuthForm mode="register" />
}
