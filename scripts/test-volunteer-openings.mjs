import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { eq } from 'drizzle-orm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
function load(path, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }
  })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, console, Request, Response, setTimeout,
    process: { env: { NODE_ENV: 'production' } },
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name)
  })
  return module.exports
}
const directory = mkdtempSync(join(tmpdir(), 'dvclc-volunteer-openings-'))
const client = createClient({ url: pathToFileURL(join(directory, 'test.db')).href })
const schema = load('lib/schema.ts')
const db = drizzle(client, { schema })
const pure = load('lib/volunteer-openings.ts')
const groups = load('lib/volunteer-job-groups.ts')
let viewer = 'parent'
const database = {
  ensureSessionClassrooms: async () => {}, ensureSessionVolunteerJobs: async () => {},
  getGuardianById: async id => (await db.select().from(schema.guardians).where(eq(schema.guardians.id, id)))[0],
  getGlobalSetting: async () => null
}
const assignmentMaps = { getClassTeachingAssignmentMaps: async () => ({ coTeachers: new Map(), studentTeachers: new Map() }) }
const mocks = {
  'server-only': {}, '@/lib/db': { db }, '@/lib/schema': schema,
  './volunteer-job-groups': groups, './volunteer-openings': pure, '@/lib/volunteer-openings': pure,
  '@/lib/database': database, '@/lib/class-teaching-assignments': assignmentMaps,
  '@/lib/server-auth': { getAuthenticatedUser: async () => ({ user: { id: viewer } }), getAuthenticatedUserSession: async () => ({ session: { user: { id: viewer } } }) },
  '@/lib/registration-events': { publishRegistrationUpdate: () => {} }
}
const access = load('lib/volunteer-job-access.ts', mocks)
mocks['@/lib/volunteer-job-access'] = access
const catalog = load('lib/registration-schedules.ts', mocks)
const hold = load('app/api/registration/holds/volunteer/route.ts', mocks).POST
const request = body => new Request('http://localhost/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const openFor = (guardianId, period = 'first', viewerUserId = guardianId) => access.isLastResortVolunteerJobOpen('on-call', 'session', period, db, undefined, { viewerUserId, guardianId })
const future = new Date(Date.now() + 3600000).toISOString()
const past = new Date(Date.now() - 3600000).toISOString()

try {
  const dialect = new SQLiteSyncDialect()
  for (const table of [schema.guardians, schema.userGroups, schema.userGroupMemberships, schema.volunteerJobs, schema.sessionVolunteerJobs, schema.volunteerAssignments, schema.sessions, schema.schedules, schema.classTeachingRequests, schema.sessionClassrooms, schema.children, schema.classRegistrations, schema.familyRegistrationStatus, schema.familySessionFees, schema.classCoTeachers, schema.classStudentTeachers]) {
    const { name, columns } = getTableConfig(table)
    const definitions = columns.map(column => {
      let sql = `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`
      if (column.default !== undefined) {
        const value = column.default
        sql += ` DEFAULT ${typeof value === 'object' ? dialect.sqlToQuery(value).sql : typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : Number(value)}`
      }
      return sql
    })
    await client.execute(`CREATE TABLE "${name}" (${definitions.join(', ')})`)
  }
  for (const [id, familyId] of [['parent', 'family'], ['board-parent', 'family'], ['other', 'other-family']]) {
    await db.insert(schema.guardians).values({ id, familyId, firstName: id, lastName: 'Test', email: `${id}@example.com` })
  }
  await db.insert(schema.userGroups).values({ id: 'board', slug: 'board', name: 'Board' })
  await db.insert(schema.userGroupMemberships).values({ id: 'membership', userId: 'board-parent', groupId: 'board' })
  await db.insert(schema.sessions).values({ id: 'session', name: 'Session', isActive: true })
  for (const [id, title, quantity, restricted, isLastResort, jobType] of [
    ['admin', 'Private admin job', 7, true, false, 'period_based'],
    ['front', 'Front Desk', 1, false, false, 'period_based'],
    ['hall', 'Hall Monitor', 2, false, false, 'period_based'],
    ['on-call', 'On Call', 99, false, true, 'period_based'],
    ['setup', 'General setup', 5, false, false, 'non_period']
  ]) {
    await db.insert(schema.volunteerJobs).values({ id, title, description: title, jobType, quantityAvailable: quantity, allowedGroupIds: JSON.stringify(restricted ? ['board'] : []), isLastResort, createdBy: 'board-parent' })
    await db.insert(schema.sessionVolunteerJobs).values({ id: `sj-${id}`, sessionId: 'session', volunteerJobId: id, quantityAvailable: quantity, jobType })
  }
  const insert = (id, jobId, period, status, holdExpiresAt = null) => db.insert(schema.volunteerAssignments).values({
    id, guardianId: 'other', familyId: 'other-family', sessionId: 'session', volunteerType: 'volunteer_job', volunteerJobId: jobId, period, status, holdExpiresAt
  })
  for (const period of ['first', 'second', 'third']) {
    await insert(`front-${period}`, 'front', period, 'assigned')
    await insert(`hall-a-${period}`, 'hall', period, 'pending')
    await insert(`hall-b-${period}`, 'hall', period, 'hold', future)
  }

  // The production failure: only a hidden, restricted job still has capacity.
  assert.equal(await openFor('parent'), true)
  assert.equal(await openFor('board-parent'), false, 'Eligible board guardians must fill Admin first')
  assert.equal(await openFor('parent', 'first', 'board-parent'), true, 'A visible job that the selected guardian cannot take must not block On Call')
  let payload = await catalog.getRegistrationSchedules('session', 'parent')
  let onCall = payload.volunteerJobs.find(job => job.id === 'on-call')
  assert.equal(onCall.lastResortOpenPeriods.first, true)
  assert.deepEqual(Array.from(onCall.lastResortEligibleGuardianIds.first).sort(), ['board-parent', 'parent'])
  assert.ok(!payload.volunteerJobs.some(job => job.id === 'admin'))
  payload = await catalog.getRegistrationSchedules('session', 'board-parent')
  onCall = payload.volunteerJobs.find(job => job.id === 'on-call')
  assert.deepEqual(Array.from(onCall.lastResortEligibleGuardianIds.first), ['parent'])
  assert.equal(onCall.lastResortOpenPeriods.first, true, 'Mixed-eligibility families can choose the guardian who qualifies')

  let response = await hold(request({ sessionId: 'session', guardianId: 'parent', period: 'first', volunteerType: 'volunteer_job', volunteerJobId: 'on-call' }))
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()))
  const reserved = await response.json()
  await db.delete(schema.volunteerAssignments).where(eq(schema.volunteerAssignments.id, reserved.holdId))
  viewer = 'board-parent'
  response = await hold(request({ sessionId: 'session', guardianId: 'board-parent', period: 'first', volunteerType: 'volunteer_job', volunteerJobId: 'on-call' }))
  assert.equal(response.status, 409, 'The hold API must enforce eligibility-specific locking')

  // Reopening a public slot only relocks the affected hour.
  await db.update(schema.volunteerAssignments).set({ holdExpiresAt: past }).where(eq(schema.volunteerAssignments.id, 'hall-b-second'))
  assert.equal(await openFor('parent', 'second'), false, 'Expired holds release slots and relock On Call')
  assert.equal(await openFor('parent', 'first'), true)
  payload = await catalog.getRegistrationSchedules('session', 'parent')
  onCall = payload.volunteerJobs.find(job => job.id === 'on-call')
  assert.equal(onCall.lastResortOpenPeriods.second, false)
  assert.equal(onCall.lastResortOpenPeriods.third, true)
  await db.update(schema.volunteerAssignments).set({ holdExpiresAt: future, period: '2' }).where(eq(schema.volunteerAssignments.id, 'hall-b-second'))
  assert.equal(await openFor('parent', 'second'), true, 'Legacy numeric periods occupy the same hour')
  assert.equal((await catalog.getRegistrationSchedules('session', 'parent')).volunteerJobs.find(job => job.id === 'on-call').lastResortOpenPeriods.second, true)

  await db.update(schema.volunteerJobs).set({ isActive: false }).where(eq(schema.volunteerJobs.id, 'admin'))
  assert.equal(await openFor('board-parent'), true, 'Inactive jobs must not block fallback jobs')
  await db.update(schema.volunteerJobs).set({ isActive: true }).where(eq(schema.volunteerJobs.id, 'admin'))

  // The finder must show helpers even if no student seats remain.
  await db.insert(schema.sessionClassrooms).values({ id: 'room', sessionId: 'session', classroomId: 'base-room', name: 'Room A' })
  await db.insert(schema.classTeachingRequests).values({ id: 'class', sessionId: 'session', className: 'Full student class', description: 'Class', gradeRange: 'All Ages', maxStudents: 0, helpersNeeded: 2, teacherName: 'Staff' })
  await db.insert(schema.schedules).values({ id: 'schedule', sessionId: 'session', classTeachingRequestId: 'class', classroomId: 'base-room', sessionClassroomId: 'room', period: 'first', status: 'published' })
  await db.insert(schema.volunteerAssignments).values({ id: 'helper', sessionId: 'session', familyId: 'other-family', guardianId: 'other', period: 'first', volunteerType: 'helper', scheduleId: 'schedule', status: 'hold', holdExpiresAt: future })
  payload = await catalog.getRegistrationSchedules('session', 'parent')
  let openings = pure.getVolunteerOpenings('first', payload.schedules, payload.volunteerJobs, payload.volunteerJobAssignmentCounts)
  assert.equal(payload.schedules[0].availableSpots, 0)
  assert.equal(openings.find(opening => opening.schedule).available, 1, 'Live helper holds occupy slots')
  assert.ok(openings.some(opening => opening.title === 'On Call'))
  assert.ok(!openings.some(opening => opening.title === 'Front Desk'), 'Full jobs are not advertised as open')
  assert.ok(!openings.some(opening => opening.title === 'Private admin job'), 'Private job details are not leaked')

  const baseContext = {
    getVolunteerAssignmentForPeriod: () => null,
    hasGuardianConflictInPeriod: () => false,
    addVolunteerAssignment: async () => {}
  }
  const Finder = load('app/components/AvailableVolunteerSlots.tsx', {
    '@/lib/volunteer-openings': pure,
    './RegistrationContext': { useRegistration: () => baseContext },
    './ToastContainer': { useToast: () => ({ showSuccess: () => {} }) },
    './Modal': { default: ({ isOpen, children }) => isOpen ? children : null, __esModule: true }
  }).default
  const guardianRows = await db.select().from(schema.guardians).where(eq(schema.guardians.familyId, 'family'))
  const props = { schedules: payload.schedules, jobs: payload.volunteerJobs, assignmentCounts: payload.volunteerJobAssignmentCounts, guardians: guardianRows, teachingAssignments: [] }
  let html = renderToStaticMarkup(React.createElement(Finder, props))
  assert.match(html, /Find an open volunteer slot/)
  assert.match(html, /Full student class — Class helper/)
  assert.match(html, /Sign up — First Hour/)
  assert.ok(!html.includes('Private admin job'))
  baseContext.hasGuardianConflictInPeriod = () => true
  html = renderToStaticMarkup(React.createElement(Finder, props))
  assert.match(html, /No available guardian this hour/)
  assert.match(html, /disabled=/)
  baseContext.hasGuardianConflictInPeriod = () => false

  // Both shortcut types must reserve the correct assignment, not a student seat.
  const find = (element, predicate) => {
    if (!element || typeof element !== 'object') return
    if (predicate(element)) return element
    for (const child of [element.props?.children].flat(Infinity)) {
      const found = find(child, predicate)
      if (found) return found
    }
  }
  for (const selectedId of ['helper:schedule', 'job:sj-on-call:first']) {
    let hook = 0
    let captured
    const values = [selectedId, false, '']
    baseContext.addVolunteerAssignment = async assignment => { captured = assignment }
    const SelectedFinder = load('app/components/AvailableVolunteerSlots.tsx', {
      '@/lib/volunteer-openings': pure,
      react: { useEffect: () => {}, useState: () => [values[hook++], () => {}] },
      './RegistrationContext': { useRegistration: () => baseContext },
      './ToastContainer': { useToast: () => ({ showSuccess: () => {} }) },
      './Modal': { default: ({ isOpen, children }) => isOpen ? children : null, __esModule: true }
    }).default
    const tree = SelectedFinder(props)
    const signup = find(tree, element => element.type === 'button' && element.props.children?.[0] === 'parent')
    assert.ok(signup, 'A free eligible guardian can be selected from the finder')
    signup.props.onClick()
    assert.equal(captured.guardianId, 'parent')
    assert.equal(captured.period, 'first')
    if (selectedId.startsWith('helper')) {
      assert.equal(captured.volunteerType, 'helper')
      assert.equal(captured.scheduleId, 'schedule')
    } else {
      assert.equal(captured.volunteerType, 'volunteer_job')
      assert.equal(captured.volunteerJobId, 'on-call')
      assert.equal(captured.sessionVolunteerJobId, 'sj-on-call')
    }
    await Promise.resolve()
  }

  // The older job grid must offer On Call only to the eligible family member.
  const boardPayload = await catalog.getRegistrationSchedules('session', 'board-parent')
  const boardOnCall = boardPayload.volunteerJobs.find(job => job.id === 'on-call')
  let jobHook = 0
  const jobStates = [boardOnCall, 'first', true]
  const JobGrid = load('app/components/VolunteerJobsGrid.tsx', {
    react: { useEffect: () => {}, useState: () => [jobStates[jobHook++], () => {}] },
    './RegistrationContext': { useRegistration: () => ({ ...baseContext, getGuardianConflictDetails: () => null }) },
    './ToastContainer': { useToast: () => ({ showSuccess: () => {}, showError: () => {} }) },
    './Modal': { default: ({ isOpen, children }) => isOpen ? children : null, __esModule: true }
  }).default
  html = renderToStaticMarkup(React.createElement(JobGrid, { volunteerJobs: boardPayload.volunteerJobs, guardians: guardianRows, jobAssignmentCounts: boardPayload.volunteerJobAssignmentCounts }))
  assert.ok(html.includes('parent Test'))
  assert.ok(!html.includes('board-parent Test'), 'A board guardian with an open Admin job cannot select On Call')

  // Direct batch submission uses the same per-guardian unlock, not just the UI.
  const batch = load('app/api/registration/batch-register/route.ts', {
    ...mocks,
    '@/lib/student-teachers': { getStudentTeacherAssignment: async () => null },
    '@/lib/user-groups': { getRegistrationAccess: async () => ({ isOpen: true }) },
    '@/lib/fee-calculation': { createOrUpdateFamilySessionFee: async () => {} },
    '@/lib/grades': { isGradeWithinRange: () => true },
    '@/lib/email': { sendRegistrationConfirmationEmail: async () => {}, sendRegistrationOverrideNotificationEmail: async () => {} },
    '@/lib/class-fee-ledger': { syncClassCharges: async () => 0 },
    '@/lib/waitlist': { getNextWaitlistRank: async () => 1 }
  }).POST
  const selection = guardianId => ({ sessionId: 'session', registrations: [], volunteerAssignments: [{ guardianId, guardianName: guardianId, period: 'third', volunteerType: 'volunteer_job', volunteerJobId: 'on-call', jobTitle: 'On Call' }] })
  viewer = 'board-parent'
  assert.equal((await batch(request(selection('board-parent')))).status, 409)
  viewer = 'parent'
  response = await batch(request(selection('parent')))
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()))
  console.log('On Call eligibility-specific unlock, mixed families, hidden jobs, active/pending/expired holds, numeric periods, hold/checkout enforcement, and visible helper/job openings passed.')
} finally {
  client.close()
  rmSync(directory, { recursive: true, force: true })
}
