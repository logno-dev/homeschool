import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { eq } from 'drizzle-orm'

const require = createRequire(import.meta.url)
function load(path, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } })
  const module = { exports: {} }
  vm.runInNewContext(outputText, {
    module, exports: module.exports, console: { error() {} },
    setTimeout: callback => callback(),
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name)
  })
  return module.exports
}

const client = createClient({ url: 'file::memory:' })
const schema = load('lib/schema.ts')
const db = drizzle(client)
try {
  await client.execute('CREATE TABLE newsletters (id TEXT PRIMARY KEY, status TEXT, resend_segment_id TEXT, resend_broadcast_id TEXT)')
  const fixtures = [
    ['sent', 'sent', 'segment-sent', 'broadcast-sent'],
    ['queued', 'sent', 'segment-queued', 'broadcast-queued'],
    ['scheduled', 'provider_scheduled', 'segment-scheduled', 'broadcast-scheduled'],
    ['failed', 'failed', 'segment-failed', 'broadcast-failed'],
    ['legacy', 'sent', 'segment-legacy', null],
    ['already-cleaned', 'sent', null, 'broadcast-cleaned'],
    ['retry', 'sent', 'segment-retry', 'broadcast-retry'],
    ['lookup-error', 'sent', 'segment-lookup-error', 'broadcast-lookup-error']
  ]
  for (const args of fixtures) await client.execute({ sql: 'INSERT INTO newsletters VALUES (?, ?, ?, ?)', args })
  let failDelete = true
  let failLookup = true
  const deleted = []
  const checked = []
  const { cleanupSentNewsletterSegments } = load('lib/newsletter-segment-cleanup.ts', {
    'server-only': {},
    '@/lib/db': { db },
    '@/lib/schema': schema,
    '@/lib/email': {
      getNewsletterBroadcast: async id => {
        checked.push(id)
        if (failLookup && id === 'broadcast-lookup-error') throw new Error('Lookup unavailable')
        return { status: id === 'broadcast-queued' ? 'queued' : 'sent' }
      },
      deleteNewsletterSegment: async id => {
        if (failDelete && id === 'segment-retry') throw new Error('Provider unavailable')
        deleted.push(id)
      }
    }
  })
  const result = await cleanupSentNewsletterSegments()
  assert.equal(result.cleaned, 1)
  assert.equal(result.pending, 1)
  assert.equal(result.errors.length, 2)
  assert.deepEqual(deleted, ['segment-sent'])
  assert.ok(!checked.includes('broadcast-scheduled'))
  assert.ok(!checked.includes('broadcast-failed'))
  const rows = await client.execute('SELECT * FROM newsletters')
  const sent = rows.rows.find(row => row.id === 'sent')
  assert.equal(sent.resend_segment_id, null)
  assert.equal(sent.resend_broadcast_id, 'broadcast-sent', 'Broadcast history remains available')
  assert.equal(rows.rows.find(row => row.id === 'retry').status, 'sent', 'Cleanup failure does not fail a sent campaign')
  assert.equal(rows.rows.find(row => row.id === 'retry').resend_segment_id, 'segment-retry', 'Failed cleanup remains retryable')
  failDelete = false
  failLookup = false
  const retry = await cleanupSentNewsletterSegments()
  assert.equal(retry.cleaned, 2)
  assert.equal(retry.errors.length, 0)
  assert.equal(deleted.filter(id => id === 'segment-sent').length, 1, 'Already-cleaned segments are skipped')
  const sentAgain = await db.select({ id: schema.newsletters.id }).from(schema.newsletters).where(eq(schema.newsletters.status, 'sent'))
  assert.equal(sentAgain.length, 6)
  console.log('Sent-only segment cleanup, queued/scheduled safety, preserved broadcast history, and independent cleanup retries verified.')
} finally {
  client.close()
}
