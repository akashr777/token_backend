'use client'

import { useState } from 'react'

interface Clinic {
  id: string
  clinic_name: string
  phone_number: string
  email: string | null
  address: string | null
  city: string | null
  state: string | null
  created_at: string | null
  owner: {
    id: string
    full_name: string | null
    phone_number: string | null
  } | null
}

interface ClinicApprovalsListProps {
  clinics: Clinic[]
}

export default function ClinicApprovalsList({ clinics }: ClinicApprovalsListProps) {
  const [approving, setApproving] = useState<string | null>(null)
  const [rejecting, setRejecting] = useState<string | null>(null)
  const [rejectionReason, setRejectionReason] = useState('')
  const [showRejectForm, setShowRejectForm] = useState<string | null>(null)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  const handleApprove = async (clinicId: string) => {
    setApproving(clinicId)
    setMessage(null)

    try {
      const response = await fetch(`/api/admin/clinic-approvals/${clinicId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve' }),
      })

      const data = await response.json()

      if (!response.ok) {
        setMessage({ type: 'error', text: data.error || 'Failed to approve clinic' })
        return
      }

      setMessage({ type: 'success', text: 'Clinic approved successfully' })
      window.location.reload()
    } catch (error) {
      setMessage({ type: 'error', text: 'Failed to approve clinic' })
    } finally {
      setApproving(null)
    }
  }

  const handleReject = async (clinicId: string) => {
    if (!rejectionReason.trim()) {
      setMessage({ type: 'error', text: 'Please provide a rejection reason' })
      return
    }

    setRejecting(clinicId)
    setMessage(null)

    try {
      const response = await fetch(`/api/admin/clinic-approvals/${clinicId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'reject',
          rejection_reason: rejectionReason,
        }),
      })

      const data = await response.json()

      if (!response.ok) {
        setMessage({ type: 'error', text: data.error || 'Failed to reject clinic' })
        return
      }

      setMessage({ type: 'success', text: 'Clinic rejected successfully' })
      setRejectionReason('')
      setShowRejectForm(null)
      window.location.reload()
    } catch (error) {
      setMessage({ type: 'error', text: 'Failed to reject clinic' })
    } finally {
      setRejecting(null)
    }
  }

  if (clinics.length === 0) {
    return (
      <div style={{ textAlign: 'center', padding: '40px 20px', color: 'var(--muted)' }}>
        <p>No pending clinic applications to review.</p>
      </div>
    )
  }

  return (
    <div>
      {message && (
        <div
          className={`alert ${message.type === 'success' ? 'alert-success' : 'alert-error'}`}
          role="alert"
          style={{ marginBottom: 20 }}
        >
          {message.text}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {clinics.map((clinic) => (
          <div
            key={clinic.id}
            style={{
              padding: 16,
              border: '1px solid var(--border)',
              borderRadius: 8,
              backgroundColor: '#f8fafc',
            }}
          >
            <div style={{ marginBottom: 12 }}>
              <h3 style={{ margin: '0 0 8px', fontSize: '1.1rem', fontWeight: 600 }}>
                {clinic.clinic_name}
              </h3>
              <div style={{ fontSize: '0.9rem', color: 'var(--muted)' }}>
                Applied on {clinic.created_at ? new Date(clinic.created_at).toLocaleDateString() : 'N/A'}
              </div>
            </div>

            <div style={{ marginBottom: 16, fontSize: '0.9rem' }}>
              <div style={{ marginBottom: 4 }}>
                <strong>Owner:</strong> {clinic.owner?.full_name || 'N/A'} ({clinic.owner?.phone_number || 'N/A'})
              </div>
              <div style={{ marginBottom: 4 }}>
                <strong>Phone:</strong> {clinic.phone_number}
              </div>
              {clinic.email && (
                <div style={{ marginBottom: 4 }}>
                  <strong>Email:</strong> {clinic.email}
                </div>
              )}
              {clinic.address && (
                <div style={{ marginBottom: 4 }}>
                  <strong>Address:</strong> {clinic.address}
                </div>
              )}
              {clinic.city && clinic.state && (
                <div style={{ marginBottom: 4 }}>
                  <strong>Location:</strong> {clinic.city}, {clinic.state}
                </div>
              )}
            </div>

            {showRejectForm === clinic.id ? (
              <div style={{ marginBottom: 12 }}>
                <label htmlFor={`reject-reason-${clinic.id}`} className="label">
                  Rejection Reason (required)
                </label>
                <textarea
                  id={`reject-reason-${clinic.id}`}
                  className="input"
                  style={{ minHeight: 80, resize: 'vertical' }}
                  placeholder="Explain why this clinic application is being rejected..."
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  disabled={rejecting === clinic.id}
                />
                <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={rejecting === clinic.id}
                    onClick={() => handleReject(clinic.id)}
                  >
                    {rejecting === clinic.id ? 'Rejecting...' : 'Confirm Rejection'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={rejecting === clinic.id}
                    onClick={() => {
                      setShowRejectForm(null)
                      setRejectionReason('')
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={approving === clinic.id}
                  onClick={() => handleApprove(clinic.id)}
                >
                  {approving === clinic.id ? 'Approving...' : 'Approve'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={approving === clinic.id}
                  onClick={() => setShowRejectForm(clinic.id)}
                >
                  Reject
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
