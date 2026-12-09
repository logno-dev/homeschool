'use client'

import { useState } from 'react'
import { getVolunteerOpenings, type VolunteerOpeningSchedule, type VolunteerOpeningJob } from '@/lib/volunteer-openings'
import { useRegistration } from './RegistrationContext'
import { useToast } from './ToastContainer'
import Modal from './Modal'

const PERIODS = [
  { id: 'first', name: 'First Hour' }, { id: 'second', name: 'Second Hour' }, { id: 'third', name: 'Third Hour' }
]
interface Guardian { id: string; firstName: string; lastName: string }
interface TeachingAssignment { guardianId: string; period: string; className: string; volunteerType: string }

export default function AvailableVolunteerSlots({ schedules, jobs, guardians, assignmentCounts, teachingAssignments }: {
  schedules: VolunteerOpeningSchedule[]
  jobs: VolunteerOpeningJob[]
  guardians: Guardian[]
  assignmentCounts: Record<string, number>
  teachingAssignments: TeachingAssignment[]
}) {
  const { addVolunteerAssignment, hasGuardianConflictInPeriod, getVolunteerAssignmentForPeriod } = useRegistration()
  const { showSuccess } = useToast()
  const [selectedId, setSelectedId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const hours = PERIODS.map(period => ({ ...period, openings: getVolunteerOpenings(period.id, schedules, jobs, assignmentCounts) }))
  const selected = hours.flatMap(hour => hour.openings).find(opening => opening.id === selectedId)
  const freeGuardians = (opening: typeof selected) => opening ? guardians.filter(guardian =>
    (!opening.eligibleGuardianIds || opening.eligibleGuardianIds.includes(guardian.id))
      && !hasGuardianConflictInPeriod(guardian.id, opening.period, teachingAssignments)
  ) : []

  const signup = async (guardian: Guardian) => {
    if (!selected || saving || !freeGuardians(selected).some(item => item.id === guardian.id)) return
    setSaving(true); setError('')
    try {
      await addVolunteerAssignment({
        guardianId: guardian.id, guardianName: `${guardian.firstName} ${guardian.lastName}`,
        period: selected.period,
        ...(selected.schedule ? {
          volunteerType: 'helper', scheduleId: selected.schedule.schedule.id,
          className: selected.schedule.classTeachingRequest.className, classroom: selected.schedule.classroom.name,
          teacher: `${selected.schedule.teacher.firstName} ${selected.schedule.teacher.lastName}`
        } : {
          volunteerType: 'volunteer_job', volunteerJobId: selected.job!.id,
          sessionVolunteerJobId: selected.job!.sessionVolunteerJobId, jobTitle: selected.job!.title
        })
      })
      setSelectedId('')
      showSuccess('Added to cart!', `${guardian.firstName} ${guardian.lastName} reserved ${selected.title}.`)
    } catch (error) { setError(error instanceof Error ? error.message : 'Unable to reserve this volunteer slot. Please refresh availability and try again.') }
    finally { setSaving(false) }
  }

  return <section aria-labelledby="available-volunteers-heading" className="mb-8 rounded-xl border border-green-200 bg-green-50 p-4 sm:p-6">
    <h2 id="available-volunteers-heading" className="text-xl font-semibold text-green-950">Find an open volunteer slot</h2>
    <p className="mt-2 text-sm text-green-900">Open class-helper positions and volunteer jobs, grouped by hour. Student seats and helper positions are separate—a full class can still need volunteers.</p>
    <p className="mt-1 text-sm text-green-900">On Call opens when the other hour-based jobs you’re eligible for are full. Class-helper openings are listed separately below.</p>
    <div className="mt-4 grid gap-4 lg:grid-cols-3">
      {hours.map(hour => {
        const current = getVolunteerAssignmentForPeriod(hour.id)
        const count = hour.openings.reduce((sum, opening) => sum + opening.available, 0)
        return <div key={hour.id} className="min-w-0 rounded-lg border border-green-200 bg-white p-4">
          <h3 className="font-semibold text-gray-900">{hour.name} <span className="text-sm font-normal text-green-800">· {count} open slot{count === 1 ? '' : 's'}</span></h3>
          {current && <p className="mt-2 text-sm text-green-800">Selected: {current.jobTitle || current.className || 'Volunteer assignment'}. Remove it from the cart first to choose a different slot.</p>}
          {!hour.openings.length && <p className="mt-3 text-sm text-gray-600">No open hour-based slots right now. Check the general jobs below, or contact registration staff if you still need an assignment.</p>}
          <ul className="mt-3 space-y-3">
            {hour.openings.map(opening => <li key={opening.id} className="rounded-lg border border-gray-200 p-3">
              <p className="text-sm font-semibold text-gray-900">{opening.title}</p>
              <p className="mt-1 text-xs text-gray-600">{opening.description}</p>
              <p className="mt-1 text-sm font-medium text-green-800">{opening.available} slot{opening.available === 1 ? '' : 's'} open</p>
              <button type="button" disabled={saving || !!current || !freeGuardians(opening).length} onClick={() => { setSelectedId(opening.id); setError('') }}
                className="mt-2 rounded-md bg-green-700 px-3 py-2 text-sm font-semibold text-white hover:bg-green-800 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-600">
                {current ? 'Volunteer already selected' : freeGuardians(opening).length ? `Sign up — ${hour.name}` : 'No available guardian this hour'}
              </button>
            </li>)}
          </ul>
        </div>
      })}
    </div>
    <Modal isOpen={!!selectedId} onClose={() => { if (!saving) setSelectedId('') }} title="Choose a volunteer" size="md">
      {selected ? <div className="space-y-3">
        <h3 className="font-semibold text-gray-900">{selected.title} · {PERIODS.find(hour => hour.id === selected.period)?.name}</h3>
        <p className="text-sm text-gray-600">Choose an eligible guardian who is free during this hour.</p>
        {freeGuardians(selected).map(guardian => <button key={guardian.id} type="button" disabled={saving}
          className="block w-full rounded-md border border-green-300 bg-green-50 p-3 text-left font-medium text-green-950 disabled:opacity-50"
          onClick={() => void signup(guardian)}>{guardian.firstName} {guardian.lastName}{saving ? ' — Reserving…' : ''}</button>)}
        {!freeGuardians(selected).length && <p className="text-sm text-amber-800">No eligible guardian is free for this slot. Review your current volunteer and teaching assignments.</p>}
      </div> : <p className="text-sm text-amber-800">This slot is no longer available. Close this window and choose another opening.</p>}
      {error && <p role="alert" className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    </Modal>
  </section>
}
