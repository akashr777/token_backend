'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'

export default function ProfileForm({
  userId,
  initialFullName,
}: {
  userId: string
  initialFullName: string
}) {
  const router = useRouter()
  const supabase = createClient()

  const [fullName, setFullName] = useState(initialFullName)
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [successMsg, setSuccessMsg] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setErrorMsg(null)
    setSuccessMsg(null)

    const trimmed = fullName.trim()
    if (trimmed.length < 2) {
      setErrorMsg('Full name must be at least 2 characters.')
      return
    }

    setSaving(true)
    try {
      // Only update full_name; role is strictly protected by DB trigger trg_protect_profile_role.
      const { error } = await supabase
        .from('profiles')
        .update({ full_name: trimmed })
        .eq('id', userId)

      if (error) {
        setErrorMsg(error.message)
        return
      }

      setSuccessMsg('Profile updated.')
      router.refresh()
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <h2 style={{ fontSize: '1.1rem', margin: '0 0 12px' }}>Account Details</h2>

      {errorMsg && (
        <div className="alert alert-error" role="alert">
          {errorMsg}
        </div>
      )}
      {successMsg && (
        <div className="alert alert-success" role="status">
          {successMsg}
        </div>
      )}

      <div className="form-group">
        <label className="label" htmlFor="profile_full_name">
          Full Name
        </label>
        <input
          id="profile_full_name"
          name="full_name"
          type="text"
          className="input"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
          required
        />
      </div>

      <button
        type="submit"
        className="btn btn-primary btn-sm-auto"
        disabled={saving}
      >
        {saving ? 'Saving...' : 'Save Name'}
      </button>
    </form>
  )
}
