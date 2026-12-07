'use client'

import { useId } from 'react'
import { formatPhoneNumber, PHONE_PATTERN } from '@/lib/phone'

export interface EmergencyContact {
  name: string
  phone: string
}

export default function RegistrationEmergencyContact({ value, onChange }: {
  value: EmergencyContact
  onChange: (contact: EmergencyContact) => void
}) {
  const id = useId()

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
      <h3 className="mb-1 font-semibold text-amber-900">Family Emergency Contact</h3>
      <p className="mb-4 text-sm text-amber-800">Provide one <span className="font-bold underline">OFFSITE</span> emergency contact name and phone number for your family. This applies to all children in this session.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={`${id}-name`} className="mb-1 block text-xs font-medium text-gray-700">Emergency contact name *</label>
          <input
            id={`${id}-name`}
            type="text"
            required
            value={value.name}
            onChange={(event) => onChange({ ...value, name: event.target.value })}
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-base text-gray-900"
            placeholder="Name"
          />
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-phone`} className="mb-1 block text-xs font-medium text-gray-700">Emergency contact phone *</label>
          <input
            id={`${id}-phone`}
            type="tel"
            inputMode="tel"
            required
            pattern={PHONE_PATTERN}
            maxLength={14}
            value={value.phone}
            onChange={(event) => onChange({ ...value, phone: formatPhoneNumber(event.target.value) })}
            className="w-full rounded-md border border-gray-300 px-3 py-2 text-base text-gray-900"
            placeholder="Phone number"
          />
        </div>
      </div>
    </div>
  )
}
