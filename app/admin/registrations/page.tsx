'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '@/lib/auth-client'
import { useRouter } from 'next/navigation'
import AdminLayout from '../../components/AdminLayout'
import Modal from '../../components/Modal'
import { useToast } from '../../components/ToastContainer'
import type { Session } from '../../../lib/schema'
import SessionOptions from '../../components/SessionOptions'
import FamilyRegistrationList, { type FamilyRegistrationSummary } from '../../components/FamilyRegistrationList'

interface RegistrationRow {
  id: string
  status: string
  holdExpiresAt: string | null
  createdAt: string
  registeredAt: string
  waitlistRank: number | null
  child: {
    id: string
    firstName: string
    lastName: string
    grade: string
    familyId: string
  }
  schedule: {
    id: string
    period: string
  }
  classTeachingRequest: {
    className: string
  }
  classroom: {
    name: string
  }
}

interface ScheduleOption {
  id: string
  classroomId: string
  period: string
  className: string
  classroom: string
  teacher: string
  maxStudents: number
  currentRegistrations: number
}

interface VolunteerAssignmentRow {
  id: string
  period: string
  volunteerType: string
  status: string
  holdExpiresAt: string | null
  guardian: {
    id: string
    firstName: string
    lastName: string
  }
  schedule?: {
    id: string
    period: string
    className: string
    classroom: string
    teacher: string
  } | null
  volunteerJob?: {
    id: string
    title: string
  } | null
}

interface VolunteerJobOption {
  id: string
  title: string
  jobType: string
  quantityAvailable: number
}

interface GuardianOption {
  id: string
  firstName: string
  lastName: string
  email: string
  phone?: string | null
}

interface ChildOption {
  id: string
  firstName: string
  lastName: string
  grade: string
  familyId: string
}

interface ClassroomOption {
  id: string
  name: string
}

interface RegistrationsResponse {
  registrations: RegistrationRow[]
  schedules: ScheduleOption[]
  volunteerAssignments: VolunteerAssignmentRow[]
  volunteerJobs: VolunteerJobOption[]
  guardians: GuardianOption[]
  children: ChildOption[]
  classrooms: ClassroomOption[]
  familyRegistrations: FamilyRegistrationSummary[]
  vacancyFlags: WaitlistVacancyFlag[]
}

interface WaitlistVacancyFlag {
  id: string
  scheduleId: string
  className: string
  period: string
  currentOpenSlots: number
  currentWaitlistCount: number
  createdAt: string
  nextStudent: null | {
    registrationId: string
    childName: string
    familyName: string
    familyEmail: string
    familyPhone: string
    guardians: GuardianOption[]
  }
}

const PERIODS = [
  { id: 'first', name: 'First Hour' },
  { id: 'second', name: 'Second Hour' },
  { id: 'lunch', name: 'Lunch' },
  { id: 'third', name: 'Third Hour' }
]

export default function AdminRegistrationsPage() {
  const { user, loading } = useAuth()
  const router = useRouter()
  const { showSuccess, showError } = useToast()

  const [sessions, setSessions] = useState<Session[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [data, setData] = useState<RegistrationsResponse | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedSchedule, setSelectedSchedule] = useState<ScheduleOption | null>(null)
  const [showClassModal, setShowClassModal] = useState(false)
  const [showMoveModal, setShowMoveModal] = useState(false)
  const [selectedRegistration, setSelectedRegistration] = useState<RegistrationRow | null>(null)
  const [targetScheduleId, setTargetScheduleId] = useState('')
  const [showAssignmentModal, setShowAssignmentModal] = useState(false)
  const [editingAssignment, setEditingAssignment] = useState<VolunteerAssignmentRow | null>(null)
  const [assignmentForm, setAssignmentForm] = useState({
    guardianId: '',
    volunteerType: 'helper',
    scheduleId: '',
    volunteerJobId: '',
    period: 'first'
  })
  const [newRegistration, setNewRegistration] = useState({ childId: '', status: 'registered' })
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const currentSessionId = useRef(selectedSessionId)
  const latestRequest = useRef(0)
  currentSessionId.current = selectedSessionId

  const refreshData = useCallback(async () => {
    if (!selectedSessionId) return
    const requestId = ++latestRequest.current
    setRefreshing(true)
    try {
      const response = await fetch(`/api/admin/registrations?sessionId=${encodeURIComponent(selectedSessionId)}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Unable to refresh registrations. Please try again.')
      const result: RegistrationsResponse = await response.json()
      // A slow response from the old session (or an older request) must not
      // overwrite the roster the administrator is currently viewing.
      if (currentSessionId.current !== selectedSessionId || requestId !== latestRequest.current) return
      setData(result)
      setSelectedSchedule(current => current ? result.schedules.find(schedule => schedule.id === current.id) || null : null)
      setRefreshError('')
    } finally {
      if (currentSessionId.current === selectedSessionId && requestId === latestRequest.current) setRefreshing(false)
    }
  }, [selectedSessionId])

  useEffect(() => {
    if (loading) return
    if (!user) {
      router.push('/signin')
      return
    }

    const loadSessions = async () => {
      try {
        setSessionsLoading(true)
        setLoadError('')
        const response = await fetch('/api/admin/sessions')
        if (!response.ok) throw new Error(response.status === 403 ? 'You do not have permission to load sessions.' : 'Unable to load sessions. Please try again.')
        if (response.ok) {
          const result = await response.json()
          const loadedSessions: Session[] = result.sessions || []
          setSessions(loadedSessions)
          setSelectedSessionId((current) => {
            if (current) return current
            const activeSession = loadedSessions.find((session) => session.isActive)
            return activeSession?.id || loadedSessions[0]?.id || ''
          })
        }
      } catch (error) {
        console.error('Error loading sessions:', error)
        setLoadError(error instanceof Error ? error.message : 'Unable to load sessions.')
      } finally {
        setSessionsLoading(false)
      }
    }

    loadSessions()
  }, [loading, user, router])

  useEffect(() => {
    if (!selectedSessionId) {
      setIsLoading(false)
      return
    }

    let active = true
    const loadRegistrations = async () => {
      try {
        setIsLoading(true)
        setLoadError('')
        setData(null)
        await refreshData()
      } catch (error) {
        console.error('Error loading registrations:', error)
        if (active) setLoadError(error instanceof Error ? error.message : 'Unable to load registrations.')
      } finally {
        if (active) setIsLoading(false)
      }
    }

    loadRegistrations()
    return () => { active = false }
  }, [selectedSessionId, refreshData])

  useEffect(() => {
    if (!selectedSessionId) return
    let active = true
    let checking = false
    let knownVersion: string | undefined
    const update = async (checkVersion: boolean) => {
      if (document.visibilityState === 'hidden' || checking) return
      checking = true
      try {
        let version: string | undefined
        if (checkVersion) {
          const response = await fetch(`/api/registration/version/${encodeURIComponent(selectedSessionId)}`, { cache: 'no-store' })
          if (!response.ok) throw new Error('Automatic registration updates failed. Use Refresh to reload the roster.')
          version = (await response.json()).updatedAt
          if (!active || (knownVersion !== undefined && version === knownVersion)) return
        }
        if (!active) return
        await refreshData()
        if (checkVersion && active) knownVersion = version
      } catch (error) {
        if (active) setRefreshError(error instanceof Error ? error.message : 'Unable to refresh registrations.')
      } finally { checking = false }
    }
    const onFocus = () => { void update(false) }
    const interval = setInterval(() => { void update(true) }, 15000)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      active = false
      clearInterval(interval)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [selectedSessionId, refreshData])

  const userName = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email || 'Admin'

  const scheduleOptions = useMemo(() => data?.schedules ?? [], [data])
  const registrationRows = useMemo(() => data?.registrations ?? [], [data])
  const volunteerAssignments = useMemo(() => data?.volunteerAssignments ?? [], [data])
  const volunteerJobs = useMemo(() => data?.volunteerJobs ?? [], [data])
  const guardians = useMemo(() => data?.guardians ?? [], [data])
  const children = useMemo(() => data?.children ?? [], [data])
  const classrooms = useMemo(() => data?.classrooms ?? [], [data])
  const familyRegistrations = useMemo(() => data?.familyRegistrations ?? [], [data])
  const vacancyFlags = useMemo(() => data?.vacancyFlags ?? [], [data])

  const schedulesByCell = useMemo(() => {
    const map = new Map<string, ScheduleOption>()
    scheduleOptions.forEach((schedule) => {
      map.set(`${schedule.classroomId}-${schedule.period}`, schedule)
    })
    return map
  }, [scheduleOptions])

  const registrationsForSchedule = useMemo(() => {
    if (!selectedSchedule) return []
    return registrationRows.filter((registration) => registration.schedule.id === selectedSchedule.id)
  }, [registrationRows, selectedSchedule])

  const registeredStudents = registrationsForSchedule.filter((registration) => registration.status === 'registered')
  const waitlistedStudents = registrationsForSchedule.filter((registration) => registration.status === 'waitlisted').sort((a, b) => (a.waitlistRank ?? Number.MAX_SAFE_INTEGER) - (b.waitlistRank ?? Number.MAX_SAFE_INTEGER) || a.registeredAt.localeCompare(b.registeredAt) || a.id.localeCompare(b.id))
  const heldStudents = registrationsForSchedule.filter((registration) => registration.status === 'hold' && !registration.holdExpiresAt)

  const volunteersForSchedule = useMemo(() => {
    if (!selectedSchedule) return []
    return volunteerAssignments.filter((assignment) => assignment.schedule?.id === selectedSchedule.id && assignment.status === 'assigned')
  }, [volunteerAssignments, selectedSchedule])
  const heldVolunteersForSchedule = useMemo(() => {
    if (!selectedSchedule) return []
    return volunteerAssignments.filter((assignment) => assignment.schedule?.id === selectedSchedule.id && assignment.status === 'hold' && !assignment.holdExpiresAt)
  }, [volunteerAssignments, selectedSchedule])

  const nonPeriodJobs = useMemo(
    () => volunteerJobs.filter((job) => job.jobType === 'non_period'),
    [volunteerJobs]
  )

  const periodJobs = useMemo(
    () => volunteerJobs.filter((job) => job.jobType === 'period_based'),
    [volunteerJobs]
  )

  const assignmentsByJob = useMemo(() => {
    const map = new Map<string, VolunteerAssignmentRow[]>()
    volunteerAssignments
      .filter((assignment) => assignment.status === 'assigned' && assignment.volunteerJob?.id)
      .forEach((assignment) => {
        const jobId = assignment.volunteerJob?.id
        if (!jobId) return
        const list = map.get(jobId) || []
        list.push(assignment)
        map.set(jobId, list)
      })
    return map
  }, [volunteerAssignments])

  const openClassModal = (schedule: ScheduleOption) => {
    setSelectedSchedule(schedule)
    setShowClassModal(true)
    void refreshData().catch(error => setRefreshError(error instanceof Error ? error.message : 'Unable to refresh the class roster.'))
    setNewRegistration({ childId: '', status: 'registered' })
  }

  const requestWithOverloadConfirmation = async (url: string, method: 'POST' | 'PATCH', payload: Record<string, unknown>) => {
    const send = (allowOverload = false) => fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, ...(allowOverload ? { allowOverload: true } : {}) })
    })

    let response = await send()
    let result = await response.json()
    if (!response.ok && result.code === 'CLASS_FULL') {
      const confirmed = window.confirm(
        `This class is full (${result.currentRegistrations}/${result.maxStudents}). Place this student in the class anyway?`
      )
      if (!confirmed) return null
      response = await send(true)
      result = await response.json()
    }

    if (!response.ok) {
      // Duplicate waitlist and other conflict responses can reveal that this
      // tab was stale. Recover the actual roster even though the write failed.
      if (response.status === 409) {
        await refreshData().catch(error => setRefreshError(error instanceof Error ? error.message : 'Unable to refresh the class roster.'))
      }
      throw new Error(result.error || 'Unable to update registration')
    }
    return result
  }

  const openMoveModal = (registration: RegistrationRow) => {
    setSelectedRegistration(registration)
    setTargetScheduleId(registration.schedule.id)
    setShowMoveModal(true)
  }

  const handleMoveRegistration = async () => {
    if (!selectedRegistration || !targetScheduleId) return
    try {
      const result = await requestWithOverloadConfirmation(`/api/admin/registrations/${selectedRegistration.id}`, 'PATCH', { scheduleId: targetScheduleId })
      if (!result) return
      showSuccess('Registration updated', 'Student moved to new class.')
      setShowMoveModal(false)
      setSelectedRegistration(null)
      setTargetScheduleId('')
      await refreshData()
    } catch (error) {
      showError('Update failed', error instanceof Error ? error.message : 'Unable to update registration')
    }
  }

  const updateRegistrationStatus = async (registrationId: string, status: string, allowWaitlistOverride = false) => {
    try {
      if (allowWaitlistOverride && !window.confirm('This student is not first on the waitlist. Override the queue order and promote them anyway?')) return
      const result = await requestWithOverloadConfirmation(`/api/admin/registrations/${registrationId}`, 'PATCH', { status, allowWaitlistOverride })
      if (!result) return
      showSuccess('Registration updated', result.vacancyFlag ? 'Student promoted and a follow-up was created for the newly opened class.' : result.swappedFromScheduleId ? 'Student promoted and moved from their previous class.' : 'Status updated successfully.')
      await refreshData()
    } catch (error) {
      showError('Update failed', error instanceof Error ? error.message : 'Unable to update registration')
    }
  }

  const resolveVacancyFlag = async (flagId: string) => {
    try {
      const response = await fetch(`/api/admin/waitlist-vacancies/${flagId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }) })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || 'Unable to resolve follow-up')
      showSuccess('Follow-up resolved', 'The waitlist opportunity was marked resolved.')
      await refreshData()
    } catch (error) {
      showError('Update failed', error instanceof Error ? error.message : 'Unable to resolve follow-up')
    }
  }

  const handleAddStudent = async () => {
    if (!selectedSchedule || !newRegistration.childId) return
    try {
      const result = await requestWithOverloadConfirmation('/api/admin/registrations', 'POST', {
        sessionId: selectedSessionId,
        scheduleId: selectedSchedule.id,
        childId: newRegistration.childId,
        status: newRegistration.status
      })
      if (!result) return
      showSuccess('Student added', 'Registration created successfully.')
      setNewRegistration({ childId: '', status: 'registered' })
      await refreshData()
    } catch (error) {
      showError('Add failed', error instanceof Error ? error.message : 'Unable to add student')
    }
  }

  const openAssignmentModal = (assignment?: VolunteerAssignmentRow, job?: VolunteerJobOption) => {
    setEditingAssignment(assignment || null)
    if (assignment) {
      setAssignmentForm({
        guardianId: assignment.guardian.id,
        volunteerType: assignment.volunteerType,
        scheduleId: assignment.volunteerType === 'volunteer_job' ? '' : assignment.schedule?.id || selectedSchedule?.id || '',
        volunteerJobId: assignment.volunteerJob?.id || '',
        period: assignment.period
      })
    } else {
      setAssignmentForm({
        guardianId: '',
        volunteerType: job ? 'volunteer_job' : 'helper',
        scheduleId: job ? '' : selectedSchedule?.id || '',
        volunteerJobId: job?.id || '',
        period: job?.jobType === 'non_period' ? 'non_period' : selectedSchedule?.period || 'first'
      })
    }
    setShowAssignmentModal(true)
  }

  const selectedVolunteerJob = useMemo(
    () => volunteerJobs.find((job) => job.id === assignmentForm.volunteerJobId) || null,
    [volunteerJobs, assignmentForm.volunteerJobId]
  )

  const volunteerPeriodOptions = useMemo(() => {
    if (assignmentForm.volunteerType === 'volunteer_job' && selectedVolunteerJob?.jobType === 'non_period') {
      return [{ id: 'non_period', name: 'General' }]
    }
    return PERIODS
  }, [assignmentForm.volunteerType, selectedVolunteerJob])

  const handleVolunteerJobChange = (jobId: string) => {
    const job = volunteerJobs.find((item) => item.id === jobId)
    setAssignmentForm((prev) => ({
      ...prev,
      volunteerJobId: jobId,
      period: job?.jobType === 'non_period' ? 'non_period' : prev.period
    }))
  }

  const handleSaveAssignment = async () => {
    try {
      const payload = {
        sessionId: selectedSessionId,
        guardianId: assignmentForm.guardianId,
        volunteerType: assignmentForm.volunteerType,
        scheduleId: assignmentForm.volunteerType === 'volunteer_job' ? undefined : assignmentForm.scheduleId,
        volunteerJobId: assignmentForm.volunteerType === 'volunteer_job' ? assignmentForm.volunteerJobId : undefined,
        period: assignmentForm.period
      }

      const url = editingAssignment
        ? `/api/admin/volunteer-assignments/${editingAssignment.id}`
        : '/api/admin/volunteer-assignments'
      const response = await fetch(url, {
        method: editingAssignment ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error || 'Failed to save assignment')
      }
      showSuccess('Volunteer assignment saved', 'Assignment updated successfully.')
      setShowAssignmentModal(false)
      setEditingAssignment(null)
      await refreshData()
    } catch (error) {
      showError('Assignment failed', error instanceof Error ? error.message : 'Unable to save assignment')
    }
  }

  const handleRemoveAssignment = async (assignmentId: string) => {
    try {
      const response = await fetch(`/api/admin/volunteer-assignments/${assignmentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'cancelled' })
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error || 'Failed to remove assignment')
      }
      showSuccess('Assignment removed', 'Volunteer assignment cancelled.')
      await refreshData()
    } catch (error) {
      showError('Remove failed', error instanceof Error ? error.message : 'Unable to remove assignment')
    }
  }

  if (loadError) {
    return (
      <AdminLayout userName={userName} activeTab="registrations">
        <div className="m-6 rounded-md border border-red-200 bg-red-50 p-4 text-red-800" role="alert">
          <p>{loadError}</p>
          <button type="button" onClick={() => window.location.reload()} className="mt-2 font-medium underline">Try again</button>
        </div>
      </AdminLayout>
    )
  }

  return (
    <AdminLayout userName={userName} activeTab="registrations">
      <main className="max-w-7xl mx-auto py-6 sm:px-6 lg:px-8">
        <div className="px-4 py-6 sm:px-0 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className="text-2xl font-bold text-gray-900">Registration Management</h1>
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" disabled={!selectedSessionId || refreshing} onClick={() => {
                void refreshData().catch(error => setRefreshError(error instanceof Error ? error.message : 'Unable to refresh registrations.'))
              }} className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-700 disabled:opacity-50">{refreshing ? 'Refreshing…' : 'Refresh'}</button>
              <div className="inline-flex rounded-md border border-gray-300 bg-white p-1" aria-label="Registration view">
                <button type="button" onClick={() => setViewMode('grid')} className={`rounded px-3 py-1.5 text-sm font-medium ${viewMode === 'grid' ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}>Schedule</button>
                <button type="button" onClick={() => setViewMode('list')} className={`rounded px-3 py-1.5 text-sm font-medium ${viewMode === 'list' ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}>Families</button>
              </div>
              <select
                value={selectedSessionId}
                onChange={(e) => setSelectedSessionId(e.target.value)}
                className="border border-gray-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500"
              >
                <option value="">Select session</option>
                <SessionOptions sessions={sessions} />
              </select>
            </div>
          </div>

          {refreshError && <p role="alert" className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{refreshError} Previously loaded data is still shown.</p>}
          {!isLoading && vacancyFlags.length > 0 && <section className="rounded-xl border border-amber-300 bg-amber-50 p-5"><div className="flex items-center justify-between gap-4"><div><h2 className="font-semibold text-amber-950">Waitlist follow-up needed</h2><p className="mt-1 text-sm text-amber-800">A class gained an opening after a student moved. Contact the next family before promoting them.</p></div><span className="rounded-full bg-amber-200 px-3 py-1 text-sm font-semibold text-amber-900">{vacancyFlags.length}</span></div><div className="mt-4 grid gap-3 lg:grid-cols-2">{vacancyFlags.map((flag) => <article key={flag.id} className="rounded-lg border border-amber-200 bg-white p-4"><div className="flex items-start justify-between gap-3"><div><p className="font-semibold text-gray-900">{flag.className}</p><p className="text-xs text-gray-500">{PERIODS.find((period) => period.id === flag.period)?.name || flag.period} · {flag.currentOpenSlots} open · {flag.currentWaitlistCount} waiting</p></div><button type="button" onClick={() => resolveVacancyFlag(flag.id)} className="text-xs font-medium text-gray-500 hover:text-gray-900">Mark resolved</button></div>{flag.nextStudent ? <div className="mt-3 text-sm"><p><strong>Next:</strong> {flag.nextStudent.childName} ({flag.nextStudent.familyName})</p><div className="mt-2 flex flex-wrap gap-3"><a href={`mailto:${flag.nextStudent.familyEmail}`} className="font-medium text-blue-700 hover:underline">Email family</a><a href={`tel:${flag.nextStudent.familyPhone}`} className="font-medium text-blue-700 hover:underline">Call family</a><button type="button" onClick={() => { const schedule = scheduleOptions.find((item) => item.id === flag.scheduleId); if (schedule) openClassModal(schedule) }} className="font-medium text-blue-700 hover:underline">Review waitlist</button></div></div> : <p className="mt-3 text-sm text-gray-600">The waitlist is now empty. This follow-up can be resolved.</p>}</article>)}</div></section>}

          {sessionsLoading || isLoading ? (
            <div className="text-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
              <p className="mt-2 text-gray-600">Loading registrations...</p>
            </div>
          ) : viewMode === 'list' ? (
            <FamilyRegistrationList families={familyRegistrations} sessionId={selectedSessionId} onRefresh={refreshData} />
          ) : (
            <>
            <div className="bg-white shadow rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-gray-900">Class Schedule</h2>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left font-medium text-gray-500">Classroom</th>
                      {PERIODS.map((period) => (
                        <th key={period.id} className="px-4 py-3 text-left font-medium text-gray-500">
                          {period.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200">
                    {classrooms.map((classroom) => (
                      <tr key={classroom.id}>
                        <td className="px-4 py-4 font-medium text-gray-900">
                          {classroom.name}
                        </td>
                        {PERIODS.map((period) => {
                          const schedule = schedulesByCell.get(`${classroom.id}-${period.id}`)
                          if (!schedule) {
                            return (
                              <td key={`${classroom.id}-${period.id}`} className="px-4 py-4 text-gray-400">
                                —
                              </td>
                            )
                          }
                          const isOverCapacity = schedule.currentRegistrations > schedule.maxStudents
                          const capacity = `${schedule.currentRegistrations}/${schedule.maxStudents}`
                          return (
                            <td key={`${classroom.id}-${period.id}`} className="px-4 py-4">
                              <button
                                onClick={() => openClassModal(schedule)}
                                className="w-full text-left rounded-md border border-gray-200 p-3 hover:border-blue-400 hover:bg-blue-50 transition"
                              >
                                <div className="font-medium text-gray-900">{schedule.className}</div>
                                <div className="text-xs text-gray-600">{schedule.teacher}</div>
                                <div className={`mt-2 text-xs ${isOverCapacity ? 'font-semibold text-red-600' : 'text-gray-500'}`}>
                                  {capacity} registered{isOverCapacity ? ` (over by ${schedule.currentRegistrations - schedule.maxStudents})` : ''}
                                </div>
                              </button>
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                    {classrooms.length === 0 && (
                      <tr>
                        <td className="px-6 py-6 text-center text-gray-500" colSpan={PERIODS.length + 1}>
                          No classrooms found for this session.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

          {nonPeriodJobs.length > 0 && (
            <div className="bg-white shadow rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-gray-900">General Volunteer Jobs</h2>
                <p className="text-sm text-gray-500">Volunteer opportunities not tied to a classroom hour.</p>
              </div>
              <div className="divide-y divide-gray-200">
                {nonPeriodJobs.map((job) => {
                  const assignments = assignmentsByJob.get(job.id) || []
                  const availableSpots = job.quantityAvailable - assignments.length
                  return (
                    <div key={job.id} className="px-6 py-4">
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div>
                          <div className="font-medium text-gray-900">{job.title}</div>
                          <div className="text-xs text-gray-500">
                            {assignments.length} assigned • {availableSpots} available
                          </div>
                        </div>
                        <button
                          onClick={() => openAssignmentModal(undefined, job)}
                          className="text-sm font-medium text-blue-600 hover:text-blue-700"
                        >
                          Assign Volunteer
                        </button>
                      </div>
                      {assignments.length === 0 ? (
                        <p className="mt-2 text-sm text-gray-500">No volunteers assigned yet.</p>
                      ) : (
                        <ul className="mt-3 space-y-2">
                          {assignments.map((assignment) => (
                            <li key={assignment.id} className="flex items-center justify-between rounded-md border border-gray-200 px-3 py-2">
                              <div>
                                <div className="font-medium text-gray-900">
                                  {assignment.guardian.firstName} {assignment.guardian.lastName}
                                </div>
                                <div className="text-xs text-gray-500">Volunteer Job</div>
                              </div>
                              <div className="flex items-center gap-3">
                                <button
                                  onClick={() => openAssignmentModal(assignment)}
                                  className="text-sm text-blue-600 hover:text-blue-700"
                                >
                                  Edit
                                </button>
                                <button
                                  onClick={() => handleRemoveAssignment(assignment.id)}
                                  className="text-sm text-red-600 hover:text-red-700"
                                >
                                  Remove
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {periodJobs.length > 0 && (
            <div className="bg-white shadow rounded-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-gray-900">Hour-Based Volunteer Jobs</h2>
                <p className="text-sm text-gray-500">Volunteer opportunities tied to a specific hour but not a classroom.</p>
              </div>
              <div className="divide-y divide-gray-200">
                {periodJobs.map((job) => {
                  const assignments = assignmentsByJob.get(job.id) || []
                  const availableSpots = job.quantityAvailable - assignments.length
                  return (
                    <div key={job.id} className="px-6 py-4">
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div>
                          <div className="font-medium text-gray-900">{job.title}</div>
                          <div className="text-xs text-gray-500">
                            {assignments.length} assigned • {availableSpots} available
                          </div>
                        </div>
                        <button
                          onClick={() => openAssignmentModal(undefined, job)}
                          className="text-sm font-medium text-blue-600 hover:text-blue-700"
                        >
                          Assign Volunteer
                        </button>
                      </div>
                      {assignments.length === 0 ? (
                        <p className="mt-2 text-sm text-gray-500">No volunteers assigned yet.</p>
                      ) : (
                        <ul className="mt-3 space-y-2">
                          {assignments.map((assignment) => (
                            <li key={assignment.id} className="flex items-center justify-between rounded-md border border-gray-200 px-3 py-2">
                              <div>
                                <div className="font-medium text-gray-900">
                                  {assignment.guardian.firstName} {assignment.guardian.lastName}
                                </div>
                                <div className="text-xs text-gray-500">
                                  {PERIODS.find((period) => period.id === assignment.period)?.name || assignment.period}
                                </div>
                              </div>
                              <div className="flex items-center gap-3">
                                <button
                                  onClick={() => openAssignmentModal(assignment)}
                                  className="text-sm text-blue-600 hover:text-blue-700"
                                >
                                  Edit
                                </button>
                                <button
                                  onClick={() => handleRemoveAssignment(assignment.id)}
                                  className="text-sm text-red-600 hover:text-red-700"
                                >
                                  Remove
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}
            </>
          )}
        </div>
      </main>

      <Modal
        isOpen={showClassModal}
        onClose={() => setShowClassModal(false)}
        title={selectedSchedule ? `${selectedSchedule.className} • ${selectedSchedule.classroom}` : 'Class'}
        size="lg"
      >
        {selectedSchedule && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p role="status" className="text-xs text-gray-500">{refreshing ? 'Refreshing the class roster…' : 'This roster refreshes when opened and when registrations change.'}</p>
              <button type="button" disabled={refreshing} onClick={() =>
                refreshData().catch(error => setRefreshError(error instanceof Error ? error.message : 'Unable to refresh the class roster.'))
              } className="rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 disabled:opacity-50">Refresh roster</button>
            </div>
            {refreshError && <p role="alert" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">{refreshError}</p>}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm text-gray-700">
              <div>
                <p className="font-medium text-gray-900">Teacher</p>
                <p>{selectedSchedule.teacher}</p>
              </div>
              <div>
                <p className="font-medium text-gray-900">Hour</p>
                <p>{PERIODS.find((period) => period.id === selectedSchedule.period)?.name}</p>
              </div>
              <div>
                <p className="font-medium text-gray-900">Capacity</p>
                <p className={selectedSchedule.currentRegistrations > selectedSchedule.maxStudents ? 'font-semibold text-red-600' : ''}>
                  {selectedSchedule.currentRegistrations}/{selectedSchedule.maxStudents}
                  {selectedSchedule.currentRegistrations > selectedSchedule.maxStudents
                    ? ` (over by ${selectedSchedule.currentRegistrations - selectedSchedule.maxStudents})`
                    : ''}
                </p>
              </div>
            </div>

            <div>
              {heldStudents.length > 0 && (
                <div className="mb-6 rounded-md border border-amber-200 bg-amber-50 p-4">
                  <h3 className="text-sm font-semibold text-amber-900">Needs Reassignment</h3>
                  <p className="mt-1 text-xs text-amber-800">These students were affected by a published schedule change.</p>
                  <ul className="mt-2 space-y-2">
                    {heldStudents.map((registration) => (
                      <li key={registration.id} className="flex items-center justify-between rounded-md border border-amber-200 bg-white px-3 py-2">
                        <span className="text-sm font-medium text-gray-900">{registration.child.firstName} {registration.child.lastName}</span>
                        <div className="flex items-center gap-3">
                          <button onClick={() => updateRegistrationStatus(registration.id, 'registered')} className="text-sm text-green-600 hover:text-green-700">Keep</button>
                          <button onClick={() => openMoveModal(registration)} className="text-sm text-blue-600 hover:text-blue-700">Move</button>
                          <button onClick={() => updateRegistrationStatus(registration.id, 'cancelled')} className="text-sm text-red-600 hover:text-red-700">Drop</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <h3 className="text-sm font-semibold text-gray-900">Registered Students</h3>
              {registeredStudents.length === 0 ? (
                <p className="text-sm text-gray-500 mt-2">No registered students.</p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {registeredStudents.map((registration) => (
                    <li key={registration.id} className="flex items-center justify-between rounded-md border border-gray-200 px-3 py-2">
                      <div>
                        <div className="font-medium text-gray-900">
                          {registration.child.firstName} {registration.child.lastName}
                        </div>
                        <div className="text-xs text-gray-500">Grade {registration.child.grade}</div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => openMoveModal(registration)}
                          className="text-sm text-blue-600 hover:text-blue-700"
                        >
                          Move
                        </button>
                        <button
                          onClick={() => updateRegistrationStatus(registration.id, 'cancelled')}
                          className="text-sm text-red-600 hover:text-red-700"
                        >
                          Drop
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-sm font-semibold text-gray-900">Waitlist</h3>
              {waitlistedStudents.length === 0 ? (
                <p className="text-sm text-gray-500 mt-2">No waitlisted students.</p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {waitlistedStudents.map((registration, index) => (
                    <li key={registration.id} className={`flex items-center justify-between rounded-md border px-3 py-2 ${index === 0 ? 'border-green-300 bg-green-50' : 'border-gray-200'}`}>
                      <div>
                        <div className="font-medium text-gray-900">
                          {registration.child.firstName} {registration.child.lastName}
                        </div>
                        <div className="text-xs text-gray-500"><span className={index === 0 ? 'font-semibold text-green-700' : ''}>#{index + 1}{index === 0 ? ' · First eligible' : ''}</span> · Grade {registration.child.grade} · Joined {new Date(registration.registeredAt).toLocaleDateString()}</div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => updateRegistrationStatus(registration.id, 'registered', index !== 0)}
                          title={index === 0 ? 'Promote the first student on the waitlist' : 'Promote this student out of queue order'}
                          className={index === 0 ? 'text-sm font-semibold text-green-700 hover:text-green-800' : 'text-sm font-medium text-amber-700 hover:text-amber-800'}
                        >
                          {index === 0 ? 'Promote' : 'Override order'}
                        </button>
                        <button
                          onClick={() => updateRegistrationStatus(registration.id, 'cancelled')}
                          className="text-sm text-red-600 hover:text-red-700"
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-sm font-semibold text-gray-900">Add Student</h3>
              <div className="mt-2 grid grid-cols-1 md:grid-cols-3 gap-3">
                <select
                  value={newRegistration.childId}
                  onChange={(e) => setNewRegistration({ ...newRegistration, childId: e.target.value })}
                  className="border border-gray-300 rounded-md px-3 py-2 text-sm"
                >
                  <option value="">Select child</option>
                  {children.map((child) => (
                    <option key={child.id} value={child.id}>
                      {child.firstName} {child.lastName} (Grade {child.grade})
                    </option>
                  ))}
                </select>
                <select
                  value={newRegistration.status}
                  onChange={(e) => setNewRegistration({ ...newRegistration, status: e.target.value })}
                  className="border border-gray-300 rounded-md px-3 py-2 text-sm"
                >
                  <option value="registered">Registered</option>
                  <option value="waitlisted">Waitlisted</option>
                </select>
                <button
                  onClick={handleAddStudent}
                  className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md text-sm font-medium"
                >
                  Add
                </button>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-gray-900">Volunteers</h3>
                <button
                  onClick={() => openAssignmentModal()}
                  className="text-sm font-medium text-blue-600 hover:text-blue-700"
                >
                  Add Volunteer
                </button>
              </div>
              {volunteersForSchedule.length === 0 ? (
                <p className="text-sm text-gray-500 mt-2">No volunteers assigned.</p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {volunteersForSchedule.map((assignment) => (
                    <li key={assignment.id} className="flex items-center justify-between rounded-md border border-gray-200 px-3 py-2">
                      <div>
                        <div className="font-medium text-gray-900">
                          {assignment.guardian.firstName} {assignment.guardian.lastName}
                        </div>
                        <div className="text-xs text-gray-500 capitalize">{assignment.volunteerType.replace('_', ' ')}</div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => openAssignmentModal(assignment)}
                          className="text-sm text-blue-600 hover:text-blue-700"
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => handleRemoveAssignment(assignment.id)}
                          className="text-sm text-red-600 hover:text-red-700"
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {heldVolunteersForSchedule.length > 0 && (
                <div className="mt-6 rounded-md border border-amber-200 bg-amber-50 p-4">
                  <h3 className="text-sm font-semibold text-amber-900">Volunteers Needing Reassignment</h3>
                  <ul className="mt-2 space-y-2">
                    {heldVolunteersForSchedule.map((assignment) => (
                      <li key={assignment.id} className="flex items-center justify-between rounded-md border border-amber-200 bg-white px-3 py-2">
                        <span className="text-sm font-medium text-gray-900">{assignment.guardian.firstName} {assignment.guardian.lastName}</span>
                        <div className="flex items-center gap-3">
                          <button onClick={() => openAssignmentModal(assignment)} className="text-sm text-blue-600 hover:text-blue-700">Reassign</button>
                          <button onClick={() => handleRemoveAssignment(assignment.id)} className="text-sm text-red-600 hover:text-red-700">Remove</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={showMoveModal}
        onClose={() => setShowMoveModal(false)}
        title="Move Student"
        size="md"
      >
        <div className="space-y-4">
          <select
            value={targetScheduleId}
            onChange={(e) => setTargetScheduleId(e.target.value)}
            className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
          >
            <option value="">Select class</option>
            {scheduleOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.className} • {PERIODS.find((period) => period.id === option.period)?.name || option.period} • {option.classroom} • {option.currentRegistrations}/{option.maxStudents}
              </option>
            ))}
          </select>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => setShowMoveModal(false)}
              className="px-4 py-2 text-sm text-gray-600 hover:text-gray-800"
            >
              Cancel
            </button>
            <button
              onClick={handleMoveRegistration}
              className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md text-sm font-medium"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showAssignmentModal}
        onClose={() => setShowAssignmentModal(false)}
        title={editingAssignment ? 'Edit Volunteer Assignment' : 'Assign Volunteer'}
        size="md"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Volunteer</label>
            <select
              value={assignmentForm.guardianId}
              onChange={(e) => setAssignmentForm({ ...assignmentForm, guardianId: e.target.value })}
              className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
            >
              <option value="">Select guardian</option>
              {guardians.map((guardian) => (
                <option key={guardian.id} value={guardian.id}>
                  {guardian.firstName} {guardian.lastName} ({guardian.email})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Assignment Type</label>
            <select
              value={assignmentForm.volunteerType}
              onChange={(e) => setAssignmentForm({
                ...assignmentForm,
                volunteerType: e.target.value,
                scheduleId: e.target.value === 'volunteer_job' ? '' : selectedSchedule?.id || '',
                volunteerJobId: ''
              })}
              className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
            >
              <option value="helper">Class Helper</option>
              <option value="co_teacher">Co-Teacher</option>
              <option value="teacher">Teacher</option>
              <option value="volunteer_job">Volunteer Job</option>
            </select>
          </div>
          {assignmentForm.volunteerType === 'volunteer_job' ? (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Volunteer Job</label>
              <select
                value={assignmentForm.volunteerJobId}
                onChange={(e) => handleVolunteerJobChange(e.target.value)}
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              >
                <option value="">Select job</option>
                {volunteerJobs.map((job) => (
                  <option key={job.id} value={job.id}>{job.title}</option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Class</label>
              <select
                value={assignmentForm.scheduleId}
                onChange={(e) => setAssignmentForm({ ...assignmentForm, scheduleId: e.target.value })}
                className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              >
                <option value="">Select class</option>
                {scheduleOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.className} • {PERIODS.find((period) => period.id === option.period)?.name || option.period}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Hour</label>
            <select
              value={assignmentForm.period}
              onChange={(e) => setAssignmentForm({ ...assignmentForm, period: e.target.value })}
              className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm"
              disabled={assignmentForm.volunteerType !== 'volunteer_job' || selectedVolunteerJob?.jobType === 'non_period'}
            >
              {volunteerPeriodOptions.map((period) => (
                <option key={period.id} value={period.id}>{period.name}</option>
              ))}
            </select>
          </div>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => setShowAssignmentModal(false)}
              className="px-4 py-2 text-sm text-gray-600 hover:text-gray-800"
            >
              Cancel
            </button>
            <button
              onClick={handleSaveAssignment}
              className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-md text-sm font-medium"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>
    </AdminLayout>
  )
}
