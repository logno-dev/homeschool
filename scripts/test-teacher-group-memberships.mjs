import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { eq } from 'drizzle-orm'
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'

const require = createRequire(import.meta.url)
let now = '2026-12-02T07:59:59.999Z'
class FixedDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])) }
}
function load(path, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, console, Date: FixedDate,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
  })
  return module.exports
}

const schema = load('lib/schema.ts')
const client = createClient({ url: ':memory:' })
const db = drizzle(client, { schema })
try {
  const dialect = new SQLiteSyncDialect()
  for (const table of [schema.userGroups, schema.userGroupMemberships, schema.sessions, schema.classTeachingRequests, schema.classCoTeachers, schema.scheduledJobs]) {
    const { name, columns } = getTableConfig(table)
    const definitions = columns.map(column => {
      let definition = `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}`
      if (column.default !== undefined) {
        const value = column.default
        definition += ` DEFAULT ${typeof value === 'object' ? dialect.sqlToQuery(value).sql : typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : Number(value)}`
      }
      return definition
    })
    await client.execute(`CREATE TABLE "${name}" (${definitions.join(', ')})`)
  }
  const time = load('lib/app-time.ts', { 'server-only': {}, '@/lib/db': { db }, '@/lib/schema': schema, '@/lib/timezones': {} })
  const appTime = { ...time, getAppTimezone: async () => 'America/Los_Angeles' }
  const groups = load('lib/user-groups.ts', {
    'server-only': {}, '@/lib/db': { db }, '@/lib/schema': schema, '@/lib/app-time': appTime,
    '@/lib/admin-access': load('lib/admin-access.ts'),
  })
  const reconcile = async () => JSON.parse(JSON.stringify(await groups.reconcileTeacherGroupMemberships()))
  assert.deepEqual(await reconcile(), { added: 0, removed: 0 }, 'Missing teacher group is safe')
  await db.insert(schema.userGroups).values([{ id: 'teacher', name: 'Teacher', slug: 'teacher' }, { id: 'family', name: 'Family', slug: 'family' }])
  for (const [id, endDate] of [['ending', '2026-12-01'], ['past', '2026-11-01'], ['future', '2027-06-01']]) {
    await db.insert(schema.sessions).values({ id, name: id, startDate: '2026-09-01', endDate, registrationStartDate: '2026-08-01', registrationEndDate: '2026-08-31' })
  }
  const request = (id, sessionId, guardianId, extra = {}) => db.insert(schema.classTeachingRequests).values({
    id, sessionId, guardianId, className: id, description: 'Test', gradeRange: 'K-2', status: 'approved', ...extra,
  })
  await request('ending', 'ending', 'ending-teacher', { coTeacherId: 'legacy-co' })
  await db.insert(schema.classCoTeachers).values({ id: 'co', classTeachingRequestId: 'ending', guardianId: 'modern-co' })
  await request('past', 'past', 'past-teacher')
  await request('continuing-past', 'past', 'continuing')
  await request('continuing-future', 'future', 'continuing')
  await request('future', 'future', 'future-teacher')
  await request('pending', 'future', 'pending-teacher', { status: 'pending' })
  await request('rejected', 'future', 'rejected-teacher', { status: 'rejected' })
  await request('external', 'future', 'submitter', { teacherName: 'External teacher' })
  await db.insert(schema.userGroupMemberships).values([
    { id: 'stale', userId: 'past-teacher', groupId: 'teacher' },
    { id: 'manual', userId: 'unassigned', groupId: 'teacher' },
    { id: 'family', userId: 'past-teacher', groupId: 'family' },
  ])
  assert.deepEqual(await reconcile(), { added: 5, removed: 2 })
  assert.deepEqual(await reconcile(), { added: 0, removed: 0 }, 'Reconciliation is idempotent')
  for (const id of ['ending-teacher', 'legacy-co', 'modern-co', 'continuing', 'future-teacher']) {
    assert.equal(await groups.userBelongsToGroup(id, 'teacher'), true, `${id} qualifies through the last local millisecond`)
  }
  for (const id of ['pending-teacher', 'rejected-teacher', 'submitter', 'past-teacher']) {
    await groups.syncTeacherGroupMembership(id)
    assert.equal(await groups.userBelongsToGroup(id, 'teacher'), false)
  }
  now = '2026-12-02T08:00:00.000Z'
  await groups.syncTeacherGroupMembership('ending-teacher')
  assert.equal(await groups.userBelongsToGroup('ending-teacher', 'teacher'), false, 'Event-driven sync also excludes ended sessions')
  assert.deepEqual(await reconcile(), { added: 0, removed: 2 }, 'Both co-teacher assignment formats expire at local midnight')
  assert.equal(await groups.userBelongsToGroup('continuing', 'teacher'), true)
  assert.equal(await groups.userBelongsToGroup('past-teacher', 'family'), true, 'Other groups remain untouched')

  // Exercise registration and execution through the existing scheduler.
  const scheduler = load('lib/scheduled-jobs.ts', {
    'server-only': {}, '@/lib/db': { db }, '@/lib/schema': schema, '@/lib/app-time': appTime,
    '@/lib/user-groups': groups,
    '@/lib/database': { getGradeIncrementSettings: async () => ({}) },
    '@/lib/newsletter-broadcasts': {},
    '@/lib/queued-jobs': {},
  })
  for (const name of ['queued-jobs', 'registration-holds', 'newsletters', 'grade-increment']) {
    await db.insert(schema.scheduledJobs).values({ name, enabled: false, intervalMinutes: 5 })
  }
  now = '2099-01-01T00:00:00Z'
  await db.insert(schema.userGroupMemberships).values({ id: 'stale-again', userId: 'past-teacher', groupId: 'teacher' })
  assert.deepEqual(JSON.parse(JSON.stringify((await scheduler.runScheduledJobs())['teacher-group-memberships'])), { added: 0, removed: 3 })
  const [job] = await db.select().from(schema.scheduledJobs).where(eq(schema.scheduledJobs.name, 'teacher-group-memberships'))
  assert.equal(job.intervalMinutes, 5)
  assert.equal(job.lastError, null)
  assert.ok(job.lastRunAt)
  console.log('Teacher membership expiry, timezone boundaries, future sessions, co-teachers, idempotency, and scheduled reconciliation verified.')
} finally { client.close() }
