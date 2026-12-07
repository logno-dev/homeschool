'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import RegistrationEmergencyContact, { type EmergencyContact } from './RegistrationEmergencyContact'
import { isValidPhoneNumber } from '@/lib/phone'

export default function ResumeRegistration({ sessionId, requiresEmergencyContact = false, initialEmergencyContact = { name: '', phone: '' } }: {
  sessionId: string
  requiresEmergencyContact?: boolean
  initialEmergencyContact?: EmergencyContact
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [emergencyContact, setEmergencyContact] = useState(initialEmergencyContact)

  const resume = async () => {
    if (requiresEmergencyContact && (!emergencyContact.name.trim() || !emergencyContact.phone.trim())) {
      setError('Please provide one emergency contact name and phone number for your family.')
      return
    }
    if (requiresEmergencyContact && !isValidPhoneNumber(emergencyContact.phone)) {
      setError('Use the phone number format (555) 123-4567.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/registration/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, emergencyContact }) })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || payload.conflicts?.map((conflict: { message: string }) => conflict.message).join(' ') || payload.message || 'Unable to complete registration')
      router.push('/family/payments')
      router.refresh()
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to complete registration')
    } finally { setBusy(false) }
  }

  return <div className="mt-4 space-y-2">
    {requiresEmergencyContact && <RegistrationEmergencyContact value={emergencyContact} onChange={setEmergencyContact} />}
    <button type="button" onClick={resume} disabled={busy} className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60">{busy ? 'Completing registration…' : 'Complete registration and continue to payment'}</button>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </div>
}
