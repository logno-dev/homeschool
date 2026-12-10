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
function load(path, mocks = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }
  })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, Request, Response, URL, console, setTimeout, ...globals,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name)
  })
  return module.exports
}
const directory = mkdtempSync(join(tmpdir(), 'dvclc-waitlist-refresh-'))
const client = createClient({ url: pathToFileURL(join(directory, 'test.db')).href })
const schema = load('lib/schema.ts')
const db = drizzle(client, { schema })
try {
  const dialect = new SQLiteSyncDialect()
  for (const table of [schema.sessions, schema.families, schema.guardians, schema.children, schema.classTeachingRequests, schema.schedules, schema.sessionClassrooms, schema.classRegistrations, schema.volunteerAssignments, schema.volunteerJobs, schema.sessionVolunteerJobs, schema.familyRegistrationStatus, schema.familySessionFees, schema.waitlistVacancyFlags, schema.classCoTeachers, schema.classStudentTeachers]) {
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
  await db.insert(schema.sessions).values({ id: 'session', name: 'Winter', isActive: true })
  await db.insert(schema.families).values({ id: 'family', name: 'Family' })
  await db.insert(schema.guardians).values({ id: 'guardian', familyId: 'family', firstName: 'Parent', lastName: 'Test', email: 'parent@example.com' })
  await db.insert(schema.children).values([
    { id: 'alessandra', firstName: 'Alessandra', lastName: 'Test', familyId: 'family', grade: '6' },
    { id: 'first', firstName: 'First', lastName: 'Student', familyId: 'family', grade: '6' }
  ])
  await db.insert(schema.sessionClassrooms).values({ id: 'room', sessionId: 'session', classroomId: 'base', name: 'Room 1' })
  for (const [id, className] of [['crochet', 'Beginner Crochet'], ['backup', 'Other second-hour class']]) {
    await db.insert(schema.classTeachingRequests).values({ id, sessionId: 'session', className, teacherName: 'Staff', gradeRange: 'All Ages', maxStudents: 10, helpersNeeded: 1 })
    await db.insert(schema.schedules).values({ id, sessionId: 'session', classTeachingRequestId: id, sessionClassroomId: 'room', classroomId: 'base', period: 'second', status: 'published' })
  }
  await db.insert(schema.classRegistrations).values([
    { id: 'first-entry', childId: 'first', familyId: 'family', sessionId: 'session', scheduleId: 'crochet', status: 'waitlisted', waitlistRank: 1, registeredAt: '2026-12-01T10:00:00Z' },
    { id: 'alessandra-waitlist', childId: 'alessandra', familyId: 'family', sessionId: 'session', scheduleId: 'crochet', status: 'waitlisted', waitlistRank: 2, registeredAt: '2026-12-01T11:00:00Z' },
    { id: 'alessandra-class', childId: 'alessandra', familyId: 'family', sessionId: 'session', scheduleId: 'backup', status: 'registered', emergencyContact: 'Contact', emergencyPhone: '(555) 123-4567' }
  ])
  const mocks = {
    '@/lib/db': { db }, '@/lib/schema': schema,
    '@/lib/server-auth': {
      getAuthenticatedAdmin: async () => ({ session: { user: { id: 'guardian' } } }),
      getAuthenticatedUserSession: async () => ({ session: { user: { id: 'guardian' } } })
    },
    '@/lib/fee-calculation': { refreshRegistrationFees: async () => {}, createOrUpdateFamilySessionFee: async () => {} },
    '@/lib/registration-events': { publishRegistrationUpdate: () => {} },
    '@/lib/student-teachers': { getStudentTeacherAssignment: async () => null },
    '@/lib/phone': load('lib/phone.ts'),
    '@/lib/waitlist': { getNextWaitlistRank: async () => 3 }
  }
  const api = load('app/api/admin/registrations/route.ts', mocks)
  const response = await api.GET(new Request('http://localhost/api/admin/registrations?sessionId=session'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const freshData = await response.json()
  assert.equal(freshData.registrations.filter(row => row.child.id === 'alessandra').length, 2, 'An enrolled class must not hide a waitlist in the same hour')
  const duplicate = await api.POST(new Request('http://localhost/api/admin/registrations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session', scheduleId: 'crochet', childId: 'alessandra', status: 'waitlisted' })
  }))
  assert.equal(duplicate.status, 409)
  assert.equal((await duplicate.json()).code, 'ALREADY_WAITLISTED')

  // Reproduce a stale tab: the original snapshot lacks Alessandra's waitlist.
  const staleData = { ...freshData, registrations: freshData.registrations.filter(row => row.id !== 'alessandra-waitlist') }
  const states = []
  const refs = []
  let stateIndex = 0
  let refIndex = 0
  let effects = []
  let requests = []
  let pendingRequests = []
  let onNextGet
  let toast
  const page = load('app/admin/registrations/page.tsx', {
    react: {
      useState: initial => {
        const index = stateIndex++
        if (!(index in states)) states[index] = initial
        return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      useRef: initial => {
        const index = refIndex++
        refs[index] ||= { current: initial }
        return refs[index]
      },
      useMemo: fn => fn(), useCallback: fn => fn, useEffect: fn => { effects.push(fn) }
    },
    '@/lib/auth-client': { useAuth: () => ({ user: { id: 'admin', firstName: 'Admin' }, loading: false }) },
    'next/navigation': { useRouter: () => ({ push: () => {} }) },
    '../../components/AdminLayout': { default: ({ children }) => children, __esModule: true },
    '../../components/Modal': { default: ({ isOpen, children }) => isOpen ? children : null, __esModule: true },
    '../../components/ToastContainer': { useToast: () => ({ showSuccess: () => {}, showError: (title, message) => { toast = { title, message } } }) },
    '../../components/SessionOptions': { default: () => null, __esModule: true },
    '../../components/SearchSelect': load('app/components/SearchSelect.tsx'),
    '../../components/FamilyRegistrationList': { default: () => null, __esModule: true }
  }, {
    fetch: async (url, options) => {
      requests.push({ url, options })
      if (options?.method === 'POST') return { ok: false, status: 409, json: async () => ({ error: 'Child is already on this waitlist', code: 'ALREADY_WAITLISTED' }) }
      return new Promise(resolve => {
        pendingRequests.push(resolve)
        onNextGet?.()
        onNextGet = undefined
      })
    },
    window: { addEventListener: () => {}, removeEventListener: () => {} },
    document: { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} },
    setInterval: () => 1, clearInterval: () => {}
  }).default
  function render() {
    stateIndex = 0; refIndex = 0; effects = []
    return page()
  }
  function find(element, predicate) {
    if (!element || typeof element !== 'object') return
    if (predicate(element)) return element
    for (const child of [element.props?.children].flat(Infinity)) {
      const match = find(child, predicate)
      if (match) return match
    }
  }
  render()
  states[1] = 'session'
  states[2] = staleData
  states[3] = false
  states[4] = false
  states[6] = freshData.schedules.find(row => row.id === 'crochet')
  states[7] = true
  let tree = render()
  let html = renderToStaticMarkup(tree)
  assert.ok(!html.includes('Alessandra Test</div>'), 'The stale waitlist does not yet show Alessandra')

  // Manual in-modal refresh reloads without closing the class.
  const refresh = find(tree, element => element.type === 'button' && element.props.children === 'Refresh roster')
  const refreshed = refresh.props.onClick()
  assert.equal(requests.at(-1).options.cache, 'no-store')
  pendingRequests.shift()({ ok: true, json: async () => freshData })
  await refreshed
  tree = render()
  html = renderToStaticMarkup(tree)
  assert.ok(html.includes('Alessandra Test'))
  assert.equal(states[2], freshData, 'Manual refresh finished before testing the next request')
  assert.equal(states[7], true)

  // Failed duplicate additions must still recover the server's real waitlist.
  states[2] = staleData
  states[14] = { childId: 'alessandra', status: 'waitlisted' }
  tree = render()
  const getRequested = new Promise(resolve => { onNextGet = resolve })
  const adding = find(tree, element => element.type === 'button' && element.props.children === 'Add').props.onClick()
  await getRequested
  pendingRequests.shift()({ ok: true, json: async () => freshData })
  await adding
  assert.equal(toast.message, 'Child is already on this waitlist')
  assert.equal(states[2], freshData)
  tree = render()

  // A response from the old session cannot replace the newly selected session.
  const oldRefresh = find(tree, element => element.type === 'button' && element.props.children === 'Refresh roster').props.onClick()
  states[1] = 'different-session'
  render()
  assert.equal(refs[0].current, 'different-session')
  pendingRequests.shift()({ ok: true, json: async () => staleData })
  await oldRefresh
  assert.equal(states[2], freshData)
  assert.equal(states[2].registrations.some(row => row.id === 'alessandra-waitlist'), true)

  // The parent's modification submission can retain a registered class and a
  // different waitlist in the same hour, including the existing queue rank.
  await db.insert(schema.familyRegistrationStatus).values({ id: 'status', familyId: 'family', sessionId: 'session', status: 'approved', adminOverride: true, overriddenBy: 'admin' })
  const batch = load('app/api/registration/batch-register/route.ts', {
    ...mocks,
    '@/lib/class-fee-ledger': { syncClassCharges: async () => 0 },
    '@/lib/database': { getGlobalSetting: async () => null },
    '@/lib/grades': { isGradeWithinRange: () => true },
    '@/lib/volunteer-job-access': { getVisibleVolunteerJobs: async () => new Map(), canSignUpForVolunteerJob: async () => true, isLastResortVolunteerJobOpen: async () => true },
    '@/lib/user-groups': { getRegistrationAccess: async () => ({ isOpen: true }) },
    '@/lib/email': { sendRegistrationConfirmationEmail: async () => {}, sendRegistrationOverrideNotificationEmail: async () => {} }
  }).POST
  const modified = await batch(new Request('http://localhost/api/registration/batch-register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'session', modifyRegistration: true, volunteerAssignments: [],
      registrations: [
        { childId: 'alessandra', scheduleId: 'crochet', period: 'second', className: 'Beginner Crochet', status: 'waitlisted' },
        { childId: 'alessandra', scheduleId: 'backup', period: 'second', className: 'Other second-hour class', status: 'registered' }
      ],
      emergencyContact: { name: 'Contact', phone: '(555) 123-4567' }
    })
  }))
  assert.equal(modified.status, 200, JSON.stringify(await modified.clone().json()))
  const finalData = await (await api.GET(new Request('http://localhost/api/admin/registrations?sessionId=session'))).json()
  const childEntries = finalData.registrations.filter(row => row.child.id === 'alessandra')
  assert.equal(childEntries.length, 2)
  assert.equal(childEntries.find(row => row.status === 'waitlisted').waitlistRank, 2)
  assert.equal(childEntries.find(row => row.status === 'registered').schedule.id, 'backup')

  // Exercise initial registration (NOT modify mode) through the real cart
  // context and the grid's child picker, in both selection orders.
  const initialHold = load('app/api/registration/holds/class/route.ts', {
    ...mocks,
    '@/lib/server-auth': { getAuthenticatedUser: async () => ({ user: { id: 'guardian' } }) },
    '@/lib/database': { getGuardianById: async () => ({ id: 'guardian', familyId: 'family' }) }
  }).POST
  await db.update(schema.classTeachingRequests).set({ maxStudents: 1 }).where(eq(schema.classTeachingRequests.id, 'crochet'))
  await db.update(schema.classRegistrations).set({ status: 'registered' }).where(eq(schema.classRegistrations.id, 'first-entry'))
  for (const order of [['waitlisted', 'registered'], ['registered', 'waitlisted']]) {
    await db.delete(schema.classRegistrations).where(eq(schema.classRegistrations.childId, 'alessandra'))
    await db.update(schema.familyRegistrationStatus).set({ status: 'approved', adminOverride: true, overriddenBy: 'admin' })
    const cartStates = []
    let cartHook = 0
    const provider = load('app/components/RegistrationContext.tsx', {
      react: {
        ...React,
        useState: initial => {
          const index = cartHook++
          if (!(index in cartStates)) cartStates[index] = initial
          return [cartStates[index], value => { cartStates[index] = typeof value === 'function' ? value(cartStates[index]) : value }]
        },
        useCallback: fn => fn, useEffect: () => {}
      }
    }, {
      Event, window: { dispatchEvent: () => {} },
      fetch: (url, options) => {
        assert.equal(url, '/api/registration/holds/class')
        return initialHold(new Request(`http://localhost${url}`, options))
      }
    }).RegistrationProvider
    const context = () => {
      cartHook = 0
      return provider({ sessionId: 'session', children: null }).props.value
    }
    const gridStates = []
    let gridHook = 0
    let currentContext = context()
    const classes = ['crochet', 'backup'].map(id => ({
      schedule: { id, sessionId: 'session', period: 'second', status: 'published' },
      classTeachingRequest: { id, className: id === 'crochet' ? 'Beginner Crochet' : 'Other second-hour class', description: 'Class', gradeRange: 'All Ages', maxStudents: id === 'crochet' ? 1 : 10, helpersNeeded: 1, requiresFee: false },
      classroom: { id: 'room', name: 'Room 1' }, teacher: { id: null, firstName: 'Staff', lastName: '' },
      currentRegistrations: id === 'crochet' ? 1 : 0, availableSpots: id === 'crochet' ? 0 : 10, helpersAvailable: 1,
      roster: id === 'crochet' ? [{ id: 'first', firstName: 'First', lastName: 'Student', grade: '6' }] : [], volunteers: []
    }))
    const Grid = load('app/components/RegistrationGrid.tsx', {
      react: {
        useState: initial => {
          const index = gridHook++
          if (!(index in gridStates)) gridStates[index] = initial
          return [gridStates[index], value => { gridStates[index] = typeof value === 'function' ? value(gridStates[index]) : value }]
        },
        useMemo: fn => fn(), useEffect: () => {}
      },
      './RegistrationContext': { useRegistration: () => currentContext },
      './ToastContainer': { useToast: () => ({ showSuccess: () => {}, showError: (_title, message) => { throw new Error(message) } }) },
      './Modal': { default: () => null, __esModule: true },
      './RegistrationCart': { default: () => null, __esModule: true },
      './VolunteerJobsGrid': { default: () => null, __esModule: true },
      './NonPeriodVolunteerJobs': { default: () => null, __esModule: true },
      './AvailableVolunteerSlots': { default: () => null, __esModule: true },
      '@/lib/grades': { isGradeWithinRange: () => true }
    }).default
    const gridProps = {
      sessionId: 'session', schedules: classes, guardians: [],
      children: [{ id: 'alessandra', firstName: 'Alessandra', lastName: 'Test', grade: '6', dateOfBirth: '2014-01-01' }],
      volunteerJobs: [], nonPeriodVolunteerJobs: [], teachingAssignments: []
    }
    const renderGrid = () => {
      gridHook = 0
      currentContext = context()
      return Grid(gridProps)
    }
    renderGrid()
    const text = node => {
      if (typeof node === 'string') return node
      if (!node || typeof node !== 'object') return ''
      return [node.props?.children].flat(Infinity).map(text).join('')
    }
    for (const status of order) {
      gridStates[4] = classes.find(item => item.schedule.id === (status === 'waitlisted' ? 'crochet' : 'backup'))
      gridStates[5] = true
      const choosing = renderGrid()
      const action = find(choosing, element => element.type === 'button' && text(element) === (status === 'waitlisted' ? 'Join Waitlist' : 'Add Child to Class'))
      assert.ok(action)
      action.props.onClick()
      const childPicker = renderGrid()
      const addChild = find(childPicker, element => element.type === 'button' && element.props.children === (status === 'waitlisted' ? 'Add to Waitlist' : 'Add to Cart'))
      assert.ok(addChild, `The child remains selectable when ${status} is chosen ${order.indexOf(status) === 0 ? 'first' : 'second'}`)
      await addChild.props.onClick()
    }
    const cart = context()
    assert.equal(cart.pendingRegistrations.length, 2, `Both initial selections remain in the cart (${order.join(' then ')})`)
    assert.equal(cart.pendingRegistrations.find(row => row.status === 'registered').scheduleId, 'backup')
    assert.equal(cart.pendingRegistrations.find(row => row.status === 'waitlisted').scheduleId, 'crochet')
    const checkout = await batch(new Request('http://localhost/api/registration/batch-register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'session', registrations: cart.pendingRegistrations, volunteerAssignments: [],
        emergencyContact: { name: 'Contact', phone: '(555) 123-4567' }
      })
    }))
    assert.equal(checkout.status, 200, JSON.stringify(await checkout.clone().json()))
    const saved = (await (await api.GET(new Request('http://localhost/api/admin/registrations?sessionId=session'))).json()).registrations.filter(row => row.child.id === 'alessandra')
    assert.equal(saved.length, 2)
    assert.equal(saved.find(row => row.status === 'registered').schedule.id, 'backup')
    assert.equal(saved.find(row => row.status === 'waitlisted').schedule.id, 'crochet')
  }
  console.log('Admin waitlist refresh, duplicate protection, session-race protection, and same-hour parent registration/waitlist modifications passed.')
  console.log('Initial registration: waitlist-then-register and register-then-waitlist both remain selectable, persist together in the cart, and submit successfully.')
} finally {
  client.close()
  rmSync(directory, { recursive: true, force: true })
}
