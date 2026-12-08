import OtpAuthForm from '@/components/auth/otp-auth-form'

export const dynamic = 'force-dynamic'

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>
}) {
  const params = await searchParams
  return <OtpAuthForm mode="login" redirectTo={params.next} />
}
