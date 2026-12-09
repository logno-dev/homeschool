export interface RegularVolunteerAvailability {
  quantityAvailable: number
  occupied: number
  eligibleGuardianIds: string[]
}

// Restricted jobs that this guardian cannot take must not prevent on-call signup.
export function isLastResortOpenForGuardian(guardianId: string, jobs: RegularVolunteerAvailability[]) {
  return jobs.every(job => !job.eligibleGuardianIds.includes(guardianId) || job.occupied >= job.quantityAvailable)
}

export interface VolunteerOpeningSchedule {
  schedule: { id: string; period: string }
  classTeachingRequest: { className: string }
  classroom: { name: string }
  teacher: { firstName: string; lastName: string }
  helpersAvailable: number
}

export interface VolunteerOpeningJob {
  id: string
  sessionVolunteerJobId: string
  title: string
  description: string
  quantityAvailable: number
  isLastResort?: boolean
  eligibleGuardianIds?: string[]
  lastResortOpenPeriods?: Record<string, boolean>
  lastResortEligibleGuardianIds?: Record<string, string[]>
}

export interface VolunteerOpening {
  id: string
  period: string
  title: string
  description: string
  available: number
  eligibleGuardianIds?: string[]
  schedule?: VolunteerOpeningSchedule
  job?: VolunteerOpeningJob
}

export function getVolunteerOpenings(
  period: string,
  schedules: VolunteerOpeningSchedule[],
  jobs: VolunteerOpeningJob[],
  assignmentCounts: Record<string, number>
): VolunteerOpening[] {
  return [
    ...schedules.filter(item => item.schedule.period === period && item.helpersAvailable > 0).map(item => ({
      id: `helper:${item.schedule.id}`, period,
      title: `${item.classTeachingRequest.className} — Class helper`,
      description: item.classroom.name, available: Math.max(0, item.helpersAvailable), schedule: item
    })),
    ...jobs.filter(job => !job.isLastResort || job.lastResortOpenPeriods?.[period]).map(job => ({
      id: `job:${job.sessionVolunteerJobId}:${period}`, period, title: job.title,
      description: job.description,
      available: Math.max(0, job.quantityAvailable - (assignmentCounts[`${job.sessionVolunteerJobId}:${period}`] || 0)),
      eligibleGuardianIds: job.isLastResort ? job.lastResortEligibleGuardianIds?.[period] || job.eligibleGuardianIds : job.eligibleGuardianIds,
      job
    }))
  ].filter(opening => opening.available > 0 && (!('eligibleGuardianIds' in opening) || !opening.eligibleGuardianIds || opening.eligibleGuardianIds.length > 0))
}
