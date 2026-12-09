import 'server-only'
import { db } from '@/lib/db'
import { ensureSessionClassrooms, ensureSessionVolunteerJobs } from '@/lib/database'
import {
  schedules,
  classTeachingRequests,
  guardians,
  sessionClassrooms,
  classRegistrations,
  children,
  volunteerJobs,
  sessionVolunteerJobs,
  volunteerAssignments
} from '@/lib/schema'
import { and, eq, or, gt, inArray, isNotNull } from 'drizzle-orm'
import { getVisibleVolunteerJobs } from '@/lib/volunteer-job-access'
import { getClassTeachingAssignmentMaps } from '@/lib/class-teaching-assignments'
import { isLastResortOpenForGuardian } from '@/lib/volunteer-openings'

export async function getRegistrationSchedules(sessionId: string, viewerUserId?: string) {
  await ensureSessionClassrooms(sessionId)
  await ensureSessionVolunteerJobs(sessionId)
  const now = new Date().toISOString()
  const [publishedSchedules, registrationData, volunteerData, volunteerJobAssignments, sessionJobsRaw, visibleJobs] = await Promise.all([
    db
      .select({
        schedule: schedules,
        classTeachingRequest: classTeachingRequests,
        classroom: sessionClassrooms,
        teacher: {
          id: guardians.id,
          firstName: guardians.firstName,
          lastName: guardians.lastName
        }
      })
      .from(schedules)
      .innerJoin(classTeachingRequests, eq(schedules.classTeachingRequestId, classTeachingRequests.id))
      .innerJoin(sessionClassrooms, eq(schedules.sessionClassroomId, sessionClassrooms.id))
      .leftJoin(guardians, eq(classTeachingRequests.guardianId, guardians.id))
      .where(and(
        eq(schedules.sessionId, sessionId),
        eq(schedules.status, 'published')
      )),

    db
      .select({
        scheduleId: classRegistrations.scheduleId,
        status: classRegistrations.status,
        holdExpiresAt: classRegistrations.holdExpiresAt,
        child: {
          id: children.id,
          firstName: children.firstName,
          lastName: children.lastName,
          grade: children.grade
        }
      })
      .from(classRegistrations)
      .innerJoin(children, eq(classRegistrations.childId, children.id))
      .where(and(
        eq(classRegistrations.sessionId, sessionId),
        or(
          inArray(classRegistrations.status, ['registered', 'pending']),
          and(eq(classRegistrations.status, 'hold'), gt(classRegistrations.holdExpiresAt, now))
        )
      )),

    db
      .select({
        scheduleId: volunteerAssignments.scheduleId,
        status: volunteerAssignments.status,
        holdExpiresAt: volunteerAssignments.holdExpiresAt,
        guardian: {
          id: guardians.id,
          firstName: guardians.firstName,
          lastName: guardians.lastName
        },
        volunteerType: volunteerAssignments.volunteerType
      })
      .from(volunteerAssignments)
      .innerJoin(guardians, eq(volunteerAssignments.guardianId, guardians.id))
      .where(and(
        eq(volunteerAssignments.sessionId, sessionId),
        or(
          inArray(volunteerAssignments.status, ['assigned', 'pending']),
          and(eq(volunteerAssignments.status, 'hold'), gt(volunteerAssignments.holdExpiresAt, now))
        )
      )),

    db
      .select({
        volunteerJobId: volunteerAssignments.volunteerJobId,
        period: volunteerAssignments.period,
        status: volunteerAssignments.status,
        holdExpiresAt: volunteerAssignments.holdExpiresAt
      })
      .from(volunteerAssignments)
      .where(and(
        eq(volunteerAssignments.sessionId, sessionId),
        isNotNull(volunteerAssignments.volunteerJobId),
        or(
          inArray(volunteerAssignments.status, ['assigned', 'pending']),
          and(eq(volunteerAssignments.status, 'hold'), gt(volunteerAssignments.holdExpiresAt, now))
        )
      )),

    db
      .select({
        id: volunteerJobs.id,
        sessionVolunteerJobId: sessionVolunteerJobs.id,
        title: volunteerJobs.title,
        description: volunteerJobs.description,
        quantityAvailable: sessionVolunteerJobs.quantityAvailable,
        jobType: sessionVolunteerJobs.jobType,
        fallbackJobType: volunteerJobs.jobType,
        isLastResort: volunteerJobs.isLastResort,
        isActive: sessionVolunteerJobs.isActive
      })
      .from(sessionVolunteerJobs)
      .innerJoin(volunteerJobs, eq(sessionVolunteerJobs.volunteerJobId, volunteerJobs.id))
      .where(and(
        eq(sessionVolunteerJobs.sessionId, sessionId),
        eq(sessionVolunteerJobs.isActive, true),
        eq(volunteerJobs.isActive, true)
      )),
    getVisibleVolunteerJobs(viewerUserId)
  ])

  const normalizeJobType = (value?: string | null) => {
    if (!value) return 'non_period'
    if (value === 'non-period') return 'non_period'
    if (value === 'period') return 'period_based'
    return value
  }

  const sessionJobs = (sessionJobsRaw as unknown) as Array<{
    id: string
    sessionVolunteerJobId: string
    title: string
    description: string
    quantityAvailable: number
    jobType: string | null
    fallbackJobType: string | null
    isLastResort: boolean
    isActive: boolean
  }>

  const teachingAssignments = await getClassTeachingAssignmentMaps(publishedSchedules.map(item => item.classTeachingRequest.id))

  const eligibleSessionJobs = sessionJobs.filter(job => visibleJobs.has(job.id)).map(job => ({ ...job, eligibleGuardianIds: visibleJobs.get(job.id) || [] }))

  const periodBasedJobs = eligibleSessionJobs
    .filter((job) => normalizeJobType(job.jobType || job.fallbackJobType) === 'period_based')
    .map((job) => ({
      ...job,
      jobType: normalizeJobType(job.jobType || job.fallbackJobType)
    }))

  const nonPeriodJobs = eligibleSessionJobs
    .filter((job) => normalizeJobType(job.jobType || job.fallbackJobType) === 'non_period')
    .map((job) => ({
      ...job,
      jobType: normalizeJobType(job.jobType || job.fallbackJobType)
    }))

  if (process.env.NODE_ENV !== 'production') {
    console.log('Registration job split', {
      sessionId,
      sessionJobs: sessionJobs.length,
      periodBased: periodBasedJobs.length,
      nonPeriod: nonPeriodJobs.length
    })
  }

  const registrationCountMap: Record<string, number> = {}
  const rosterMap: Record<string, Array<{ id: string; firstName: string; lastName: string; grade: string; status: string }>> = {}
  const rosterByScheduleAndChild = new Map<string, { id: string; firstName: string; lastName: string; grade: string; status: string }>()
  const statusPriority: Record<string, number> = { hold: 1, pending: 2, registered: 3 }

  registrationData.forEach((item) => {
    const scheduleId = item.scheduleId
    if (scheduleId) {
      const rosterEntry = {
        ...item.child,
        status: item.status
      }
      const key = `${scheduleId}:${item.child.id}`
      const existing = rosterByScheduleAndChild.get(key)
      if (!existing || (statusPriority[item.status] || 0) > (statusPriority[existing.status] || 0)) {
        rosterByScheduleAndChild.set(key, rosterEntry)
      }
    }
  })

  rosterByScheduleAndChild.forEach((student, key) => {
    const scheduleId = key.slice(0, key.lastIndexOf(':'))
    registrationCountMap[scheduleId] = (registrationCountMap[scheduleId] || 0) + 1
    if (!rosterMap[scheduleId]) rosterMap[scheduleId] = []
    rosterMap[scheduleId].push(student)
  })

  const volunteersMap: Record<string, Array<{ guardian: { id: string; firstName: string; lastName: string }; volunteerType: string }>> = {}
  const volunteerCountMap: Record<string, Array<string>> = {}

  volunteerData.forEach((item) => {
    const scheduleId = item.scheduleId
    if (!scheduleId) return

    if (!volunteerCountMap[scheduleId]) {
      volunteerCountMap[scheduleId] = []
    }
    volunteerCountMap[scheduleId].push(item.volunteerType)

    if (item.status === 'assigned') {
      if (!volunteersMap[scheduleId]) {
        volunteersMap[scheduleId] = []
      }
      volunteersMap[scheduleId].push({
        guardian: item.guardian,
        volunteerType: item.volunteerType
      })
    }
  })

  const enhancedSchedules = publishedSchedules.map((item) => {
    const currentHelpers = volunteerCountMap[item.schedule.id]?.filter((v) => v === 'helper').length || 0
    const assignedStudentTeachers = teachingAssignments.studentTeachers.get(item.classTeachingRequest.id) || []
    const assignedCoTeachers = teachingAssignments.coTeachers.get(item.classTeachingRequest.id) || []
    const studentTeacher = assignedStudentTeachers[0]
    const roster = rosterMap[item.schedule.id] || []
    const parentTeacher = item.classTeachingRequest.teacherName
      ? { id: null, firstName: item.classTeachingRequest.teacherName, lastName: '' }
      : item.teacher || { id: null, firstName: 'Unassigned', lastName: '' }
    return {
      ...item,
      classTeachingRequest: { ...item.classTeachingRequest, coTeacher: assignedCoTeachers.map(teacher => `${teacher.firstName} ${teacher.lastName}`).join(', ') || item.classTeachingRequest.coTeacher, coTeacherIds: assignedCoTeachers.map(teacher => teacher.id), coTeachers: assignedCoTeachers, studentTeacherChildIds: assignedStudentTeachers.map(child => child.id), studentTeachers: assignedStudentTeachers },
      // Keep the parent's guardian ID for volunteer conflict/credit logic while
      // presenting the selected child as the class teacher on schedules.
      teacher: studentTeacher ? { id: parentTeacher.id, firstName: studentTeacher.firstName, lastName: studentTeacher.lastName } : parentTeacher,
      currentRegistrations: registrationCountMap[item.schedule.id] || 0,
      availableSpots: item.classTeachingRequest.maxStudents - (registrationCountMap[item.schedule.id] || 0),
      helpersAvailable: item.classTeachingRequest.helpersNeeded - currentHelpers,
      roster: [
        ...assignedStudentTeachers.map(child => ({ ...child, status: 'student_teacher', role: 'student_teacher' as const })),
        ...roster.filter((student) => !assignedStudentTeachers.some(teacher => teacher.id === student.id))
      ],
      volunteers: volunteersMap[item.schedule.id] || []
    }
  })

  const volunteerJobAssignmentsList = (volunteerJobAssignments as unknown) as Array<{
    volunteerJobId: string | null
    period: string | null
    status: string
    holdExpiresAt: string | null
  }>

  const normalizePeriod = (period: string | null) => {
    if (!period) return null
    switch (period) {
      case '1':
      case 'first':
        return 'first'
      case '2':
      case 'second':
        return 'second'
      case '3':
      case 'third':
        return 'third'
      case 'non_period':
        return 'non_period'
      case 'lunch':
        return 'lunch'
      default:
        return period
    }
  }

  const allSessionJobs = sessionJobs as Array<{
    id: string
    sessionVolunteerJobId: string
  }>

  const jobIdToSessionIds = allSessionJobs.reduce((acc, job) => {
    if (!acc[job.id]) {
      acc[job.id] = []
    }
    acc[job.id].push(job.sessionVolunteerJobId)
    return acc
  }, {} as Record<string, string[]>)

  const volunteerJobAssignmentCounts = volunteerJobAssignmentsList.reduce((acc, assignment) => {
    const jobId = assignment.volunteerJobId
    const period = normalizePeriod(assignment.period)
    if (!jobId || !period) return acc

    const sessionJobIds = jobIdToSessionIds[jobId] || []
    sessionJobIds.forEach((sessionJobId) => {
      const key = `${sessionJobId}:${period}`
      acc[key] = (acc[key] || 0) + 1
    })

    return acc
  }, {} as Record<string, number>)

  const regularPeriodJobs = sessionJobs.filter(job => normalizeJobType(job.jobType || job.fallbackJobType) === 'period_based' && !job.isLastResort)
  const withLastResortAvailability = (job: typeof periodBasedJobs[number]) => {
    if (!job.isLastResort) return job
    const lastResortEligibleGuardianIds = Object.fromEntries(['first', 'second', 'third'].map(period => [
      period,
      job.eligibleGuardianIds.filter(guardianId => isLastResortOpenForGuardian(guardianId, regularPeriodJobs.map(regular => ({
        quantityAvailable: regular.quantityAvailable,
        occupied: volunteerJobAssignmentCounts[`${regular.sessionVolunteerJobId}:${period}`] || 0,
        eligibleGuardianIds: visibleJobs.get(regular.id) || []
      }))))
    ]))
    return {
      ...job, lastResortEligibleGuardianIds,
      lastResortOpenPeriods: Object.fromEntries(Object.entries(lastResortEligibleGuardianIds).map(([period, guardianIds]) => [period, guardianIds.length > 0]))
    }
  }
  // Keep all counts internally for eligibility-specific fallback checks, but
  // do not expose identifiers/counts for jobs hidden from this viewer.
  const visibleSessionJobIds = new Set(eligibleSessionJobs.map(job => job.sessionVolunteerJobId))

  return {
    schedules: enhancedSchedules,
    volunteerJobs: periodBasedJobs.map(withLastResortAvailability),
    nonPeriodVolunteerJobs: nonPeriodJobs,
    volunteerJobAssignmentCounts: Object.fromEntries(Object.entries(volunteerJobAssignmentCounts)
      .filter(([key]) => visibleSessionJobIds.has(key.slice(0, key.lastIndexOf(':')))))
  }
}
