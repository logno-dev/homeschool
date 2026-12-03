import 'server-only'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { randomUUID } from 'crypto'
import { db } from '@/lib/db'
import { classCoTeachers, classTeachingRequests, guardians, users, sessions, sessionRegistrationWindows, userGroupMemberships, userGroups } from '@/lib/schema'
import { getAppTimezone, parseAppDate } from '@/lib/app-time'
import { ADMIN_MODULES, type AdminModule } from '@/lib/admin-access'

export const FAMILY_GROUP_SLUG = 'family'
export const TEACHER_GROUP_SLUG = 'teacher'

type GroupDatabase = Pick<typeof db, 'select' | 'insert'>

export async function getUserGroups(userId: string) {
  try {
    return await db
      .select({ group: userGroups })
      .from(userGroupMemberships)
      .innerJoin(userGroups, eq(userGroupMemberships.groupId, userGroups.id))
      .where(eq(userGroupMemberships.userId, userId))
  } catch (error) {
    console.error('Error loading user groups:', error)
    return []
  }
}

// Registration windows are shared across a family. Keep these effective groups
// separate from personal membership checks used for administrative permissions.
export async function getFamilyRegistrationGroups(userId: string) {
  try {
    const [guardian] = await db.select({ familyId: guardians.familyId }).from(guardians).where(eq(guardians.id, userId)).limit(1)
    let familyId: string | undefined = guardian?.familyId
    if (!familyId) {
      const [user] = await db.select({ familyId: users.familyId }).from(users).where(eq(users.id, userId)).limit(1)
      familyId = user?.familyId || undefined
    }
    if (!familyId) return getUserGroups(userId)

    const familyGuardianIds = db.select({ id: guardians.id }).from(guardians).where(eq(guardians.familyId, familyId))
    return await db.selectDistinct({ group: userGroups })
      .from(userGroupMemberships)
      .innerJoin(userGroups, eq(userGroupMemberships.groupId, userGroups.id))
      .where(or(eq(userGroupMemberships.userId, userId), inArray(userGroupMemberships.userId, familyGuardianIds)))
  } catch (error) {
    console.error('Error loading family registration groups:', error)
    return []
  }
}

export async function addUserToGroup(userId: string, groupId: string, connection: GroupDatabase = db) {
  const [existingMembership] = await connection.select({ id: userGroupMemberships.id })
    .from(userGroupMemberships)
    .where(and(eq(userGroupMemberships.userId, userId), eq(userGroupMemberships.groupId, groupId)))
    .limit(1)
  if (existingMembership) return
  await connection.insert(userGroupMemberships).values({ id: randomUUID(), userId, groupId }).onConflictDoNothing()
}

export async function removeUserFromGroup(userId: string, groupId: string) {
  await db.delete(userGroupMemberships).where(and(eq(userGroupMemberships.userId, userId), eq(userGroupMemberships.groupId, groupId)))
}

export async function ensureFamilyGroupMembership(userId: string, connection: GroupDatabase = db) {
  // Signup must work even before an administrator has opened User Groups.
  await connection.insert(userGroups).values({ id: 'group-family', name: 'Family', slug: FAMILY_GROUP_SLUG, isSystem: true }).onConflictDoNothing()
  const [familyGroup] = await connection.select({ id: userGroups.id }).from(userGroups).where(eq(userGroups.slug, FAMILY_GROUP_SLUG)).limit(1)
  if (!familyGroup) throw new Error('Family user group could not be initialized')
  await addUserToGroup(userId, familyGroup.id, connection)
}

async function getEligibleTeacherIds(userId?: string) {
  const timezone = await getAppTimezone()
  const now = new Date()
  const approvedRequests = await db
    .select({
      guardianId: classTeachingRequests.guardianId,
      teacherName: classTeachingRequests.teacherName,
      coTeacherId: classTeachingRequests.coTeacherId,
      assignedCoTeacherId: classCoTeachers.guardianId,
      endDate: sessions.endDate
    })
    .from(classTeachingRequests)
    .innerJoin(sessions, eq(classTeachingRequests.sessionId, sessions.id))
    .leftJoin(classCoTeachers, eq(classCoTeachers.classTeachingRequestId, classTeachingRequests.id))
    .where(and(
      eq(classTeachingRequests.status, 'approved'),
      userId === undefined ? undefined : or(
        and(eq(classTeachingRequests.guardianId, userId), isNull(classTeachingRequests.teacherName)),
        eq(classTeachingRequests.coTeacherId, userId),
        eq(classCoTeachers.guardianId, userId)
      )
    ))

  const eligible = new Set<string>()
  for (const request of approvedRequests) {
    if (!(parseAppDate(request.endDate, timezone, true) >= now)) continue
    if (request.guardianId && request.teacherName === null) eligible.add(request.guardianId)
    if (request.coTeacherId) eligible.add(request.coTeacherId)
    if (request.assignedCoTeacherId) eligible.add(request.assignedCoTeacherId)
  }
  return eligible
}

export async function syncTeacherGroupMembership(userId: string) {
  const [teacherGroup] = await db.select({ id: userGroups.id }).from(userGroups).where(eq(userGroups.slug, TEACHER_GROUP_SLUG)).limit(1)
  if (!teacherGroup) return

  if ((await getEligibleTeacherIds(userId)).has(userId)) {
    await addUserToGroup(userId, teacherGroup.id)
  } else {
    await removeUserFromGroup(userId, teacherGroup.id)
  }
}

export async function reconcileTeacherGroupMemberships() {
  const [teacherGroup] = await db.select({ id: userGroups.id }).from(userGroups).where(eq(userGroups.slug, TEACHER_GROUP_SLUG)).limit(1)
  if (!teacherGroup) return { added: 0, removed: 0 }

  const eligible = await getEligibleTeacherIds()
  const memberships = await db.select({ userId: userGroupMemberships.userId }).from(userGroupMemberships).where(eq(userGroupMemberships.groupId, teacherGroup.id))
  const existing = new Set(memberships.map(({ userId }) => userId))
  let added = 0
  let removed = 0
  for (const userId of eligible) {
    if (existing.has(userId)) continue
    await addUserToGroup(userId, teacherGroup.id)
    added++
  }
  for (const userId of existing) {
    if (eligible.has(userId)) continue
    await removeUserFromGroup(userId, teacherGroup.id)
    removed++
  }
  return { added, removed }
}

export async function getRegistrationAccess(sessionId: string, userId: string) {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!session) return { isOpen: false, session: null, reason: 'Session not found', group: null }

  const memberships = await getFamilyRegistrationGroups(userId)
  const groupIds = memberships.map(({ group }) => group.id)
  const groupById = new Map(memberships.map(({ group }) => [group.id, group]))
  const windows = groupIds.length
    ? await db.select().from(sessionRegistrationWindows).where(and(eq(sessionRegistrationWindows.sessionId, sessionId), inArray(sessionRegistrationWindows.groupId, groupIds)))
    : []

  const now = new Date()
  const timezone = await getAppTimezone()
  const activeWindow = windows.find((window) => parseAppDate(window.startDate, timezone) <= now && now <= parseAppDate(window.endDate, timezone, true))
  if (activeWindow) {
    return { isOpen: true, session, reason: '', group: groupById.get(activeWindow.groupId) || null, windows }
  }

  const upcomingWindow = windows
    .filter((window) => parseAppDate(window.startDate, timezone) > now)
    .sort((a, b) => parseAppDate(a.startDate, timezone).getTime() - parseAppDate(b.startDate, timezone).getTime())[0]
  if (upcomingWindow) {
    return {
      isOpen: false,
      session,
      reason: `Registration opens on ${parseAppDate(upcomingWindow.startDate, timezone).toLocaleDateString('en-US', { timeZone: timezone })}`,
      group: groupById.get(upcomingWindow.groupId) || null,
      windows
    }
  }

  return { isOpen: false, session, reason: 'Registration is closed for your family’s user groups.', group: null, windows }
}

export async function userBelongsToGroup(userId: string, slug: string) {
  const groups = await getUserGroups(userId)
  return groups.some(({ group }) => group.slug === slug)
}

export async function getAdminModuleAccess(userId: string, module: AdminModule): Promise<boolean>
export async function getAdminModuleAccess(userId: string): Promise<Set<AdminModule>>
export async function getAdminModuleAccess(userId: string, module?: AdminModule): Promise<boolean | Set<AdminModule>> {
  const memberships = await getUserGroups(userId)
  const access = new Set<AdminModule>()
  for (const { group } of memberships) {
    try {
      const controls = JSON.parse(group.accessControls) as Record<string, unknown>
      for (const item of ADMIN_MODULES) if (controls[item.key] === true) access.add(item.key)
    } catch {
      // Treat malformed controls as no delegated access.
    }
  }
  return module ? access.has(module) : access
}
