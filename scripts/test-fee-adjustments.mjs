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
  vm.runInNewContext(outputText, { module, exports: module.exports, Request, Response, URL, console, require: name => mocks[name] ?? require(name) })
  return module.exports
}

const directory = mkdtempSync(join(tmpdir(), 'dvclc-fee-adjustments-'))
const client = createClient({ url: pathToFileURL(join(directory, 'test.db')).href })
const secondClient = createClient({ url: pathToFileURL(join(directory, 'test.db')).href })
const schema = load('lib/schema.ts')
const db = drizzle(client, { schema })
const mocks = { '@/lib/db': { db }, '@/lib/schema': schema }
mocks['@/lib/session-fee-rules'] = load('lib/session-fee-rules.ts')
mocks['@/lib/class-fee-ledger'] = load('lib/class-fee-ledger.ts', mocks)
mocks['@/lib/fee-calculation'] = load('lib/fee-calculation.ts', mocks)
mocks['@/lib/financial-line-items'] = load('lib/financial-line-items.ts', mocks)
mocks['@/lib/payment-snapshots'] = load('lib/payment-snapshots.ts', mocks)
const adjustments = load('lib/fee-adjustments.ts', mocks)
const { previewFeeRecalculation, recordFeeAdjustment } = adjustments
const record = input => recordFeeAdjustment(input, 'admin')
const rows = table => db.select().from(table)
const bill = async () => (await rows(schema.familySessionFees)).find(fee => fee.id === 'fee')

try {
  const dialect = new SQLiteSyncDialect()
  for (const table of [schema.families, schema.sessions, schema.users, schema.children, schema.classRegistrations, schema.schedules, schema.classTeachingRequests, schema.sessionFeeConfigs, schema.familyClassCharges, schema.familySessionFees, schema.familyFeeCredits, schema.feePayments]) {
    const { name, columns } = getTableConfig(table)
    const definitions = columns.map(column => {
      let definition = `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`
      if (column.default !== undefined) {
        const value = column.default
        definition += ` DEFAULT ${typeof value === 'object' ? dialect.sqlToQuery(value).sql : typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : Number(value)}`
      }
      return definition
    })
    await client.execute(`CREATE TABLE "${name}" (${definitions.join(', ')})`)
  }
  for (const statement of readFileSync(new URL('../drizzle/0071_fee_adjustment_audit.sql', import.meta.url), 'utf8').split('--> statement-breakpoint')) await client.execute(statement)
  await client.execute("INSERT INTO families (id, name) VALUES ('family', 'Example Family')")
  await client.execute("INSERT INTO sessions (id, name) VALUES ('fall', 'Fall')")
  await client.execute("INSERT INTO users (id, first_name, last_name) VALUES ('admin', 'Admin', 'Example')")
  await client.execute("INSERT INTO children (id, first_name) VALUES ('one', 'One'), ('two', 'Two'), ('three', 'Three')")
  await client.execute("INSERT INTO class_teaching_requests (id, class_name, fee_amount, registration_fee_exempt) VALUES ('regular', 'Regular', 5, 0), ('exempt', 'Exempt', 0, 1)")
  await client.execute("INSERT INTO schedules (id, class_teaching_request_id) VALUES ('regular', 'regular'), ('exempt', 'exempt')")
  for (const childId of ['one', 'two', 'three']) {
    await db.insert(schema.classRegistrations).values({ id: childId, childId, scheduleId: childId === 'three' ? 'exempt' : 'regular', familyId: 'family', sessionId: 'fall', status: 'registered' })
  }
  await db.insert(schema.sessionFeeConfigs).values({ id: 'config', sessionId: 'fall', firstChildFee: 45, additionalChildFee: 20, dueDate: '2026-12-01' })
  await db.insert(schema.familySessionFees).values({ id: 'fee', familyId: 'family', sessionId: 'fall', registrationFee: 85, classFees: 10, totalFee: 95, paidAmount: 95, status: 'paid', dueDate: '2026-12-01' })
  await db.insert(schema.feePayments).values({ id: 'original', familySessionFeeId: 'fee', familyId: 'family', sessionId: 'fall', amount: 95, paymentMethod: 'online', paymentDate: '2026-11-01', billingSnapshot: '{"original":true}' })

  let preview = await previewFeeRecalculation('fee')
  assert.equal(preview.childrenCount, 2)
  assert.equal(preview.after.registrationFee, 65)
  assert.equal(preview.after.totalFee, 75)
  assert.equal(preview.after.overpaymentAmount, 20)
  assert.equal((await rows(schema.familyClassCharges)).length, 0, 'Preview must not create class charges')
  assert.equal((await bill()).totalFee, 95, 'Preview must not alter the bill')
  await db.update(schema.sessionFeeConfigs).set({ firstChildFee: 46 })
  await assert.rejects(() => record({ id: 'stale', action: 'recalculate', feeId: 'fee', previewToken: preview.token, reason: 'Correct exemption' }), /changed/)
  assert.equal((await rows(schema.feeAdjustments)).length, 0)
  assert.equal((await rows(schema.familyClassCharges)).length, 0)
  await db.update(schema.sessionFeeConfigs).set({ firstChildFee: 45 })

  preview = await previewFeeRecalculation('fee')
  const recalc = { id: 'recalc', action: 'recalculate', feeId: 'fee', previewToken: preview.token, creditSurplus: true, reason: 'Corrected registration exemption' }
  const audit = await record(recalc)
  assert.equal(audit.recordedBy, 'admin')
  assert.equal(audit.amountCents, -2000)
  assert.equal(JSON.parse(audit.beforeSnapshot).fee.totalFee, 95)
  assert.equal(JSON.parse(audit.afterSnapshot).fee.totalFee, 75)
  assert.equal(JSON.parse(audit.afterSnapshot).credit.amount, 20)
  assert.equal((await bill()).paidAmount, 75)
  assert.equal((await bill()).overpaymentStatus, 'credit')
  assert.equal((await rows(schema.feePayments)).length, 1, 'Moving money to credit is not a cash refund')
  assert.equal((await record(recalc)).id, audit.id, 'Retry is idempotent')
  assert.equal((await record(Object.fromEntries(Object.entries(recalc).reverse()))).id, audit.id, 'JSON property order must not affect retry identity')
  await assert.rejects(() => record({ ...recalc, reason: 'Different action' }), /already used/)
  assert.equal((await rows(schema.familyFeeCredits)).length, 1)

  const credit = (await rows(schema.familyFeeCredits))[0]
  const refund = { id: 'refund', action: 'credit_refund', creditId: credit.id, amount: 8, method: 'paypal', reference: 'PAYPAL-REFUND-1', effectiveDate: '2026-12-07', reason: 'Parent requested partial refund' }
  const refunded = await record(refund)
  assert.equal(refunded.amountCents, 800)
  assert.equal((await rows(schema.familyFeeCredits))[0].amount, 12)
  assert.equal((await bill()).paidAmount, 75, 'Refunding a credit must not deallocate the bill again')
  assert.equal((await bill()).totalFee, 75)
  const payments = await rows(schema.feePayments)
  assert.equal(payments.find(payment => payment.id === refunded.paymentId).amount, -8)
  assert.ok(payments.find(payment => payment.id === refunded.paymentId).billingSnapshot)
  assert.equal(payments.find(payment => payment.id === 'original').billingSnapshot, '{"original":true}')
  await record(refund)
  assert.equal((await rows(schema.feePayments)).length, 2, 'Retry must not duplicate refund payment')
  await assert.rejects(() => record({ ...refund, id: 'duplicate-reference' }), /reference.*already/)
  await assert.rejects(() => record({ ...refund, id: 'too-large', reference: 'REFUND-2', amount: 13 }), /exceeds/)
  await assert.rejects(() => record({ ...refund, id: 'fraction', reference: 'REFUND-2', amount: 0.001 }), /positive amount/)
  await assert.rejects(() => record({ ...refund, id: 'bad-date', reference: 'REFUND-2', effectiveDate: '2026-02-30' }), /valid refund date/)
  await assert.rejects(() => record({ ...refund, id: 'no-reference', reference: '' }), /reference/)
  assert.equal((await rows(schema.feeAdjustments)).length, 2)
  assert.equal((await rows(schema.familyFeeCredits))[0].amount, 12)

  const concurrent = await Promise.allSettled([
    record({ ...refund, id: 'concurrent-1', reference: 'CONCURRENT-1', amount: 10 }),
    load('lib/fee-adjustments.ts', { ...mocks, '@/lib/db': { db: drizzle(secondClient, { schema }) } })
      .recordFeeAdjustment({ ...refund, id: 'concurrent-2', reference: 'CONCURRENT-2', amount: 10 }, 'admin')
  ])
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1, 'Concurrent requests cannot refund the same credit twice')
  assert.equal((await rows(schema.familyFeeCredits))[0].amount, 2)
  await record({ ...refund, id: 'finish', reference: 'FINISH', amount: 2 })
  assert.equal((await rows(schema.familyFeeCredits))[0].amount, 0)
  assert.equal((await rows(schema.familyFeeCredits))[0].status, 'refunded')
  await assert.rejects(() => record({ ...refund, id: 'spent', reference: 'SPENT', amount: 1 }), /exceeds/)

  // Recalculating later must not resurrect a credit that was already refunded.
  preview = await previewFeeRecalculation('fee')
  await record({ ...recalc, id: 'recalc-again', previewToken: preview.token })
  assert.equal((await rows(schema.familyFeeCredits)).length, 1)
  assert.equal((await rows(schema.familyFeeCredits))[0].amount, 0)
  assert.equal((await bill()).paidAmount, 75)

  // Credit already used to pay another bill is not refundable.
  await db.insert(schema.familyFeeCredits).values({ id: 'applied', familyId: 'family', sourceFeeId: 'fee', amount: 0, status: 'applied' })
  await assert.rejects(() => record({ ...refund, id: 'applied-refund', reference: 'APPLIED', creditId: 'applied', amount: 1 }), /exceeds/)
  // Older credits such as the manually issued corrections are supported too.
  await db.insert(schema.familyFeeCredits).values({ id: 'legacy', familyId: 'family', sourceFeeId: 'fee', amount: 20, notes: 'Earlier exemption correction' })
  await record({ ...refund, id: 'legacy-refund', reference: 'LEGACY', creditId: 'legacy', amount: 5 })
  assert.equal((await rows(schema.familyFeeCredits)).find(row => row.id === 'legacy').amount, 15)

  // Separate transfer of an unresolved surplus is auditable and retry-safe.
  await db.update(schema.familySessionFees).set({ paidAmount: 85, overpaymentAmount: 10, overpaymentStatus: 'pending' })
  const issue = { id: 'issue', action: 'credit_issue', feeId: 'fee', expectedOverpayment: 10, reason: 'Hold remaining overpayment as credit' }
  await assert.rejects(() => record({ ...issue, id: 'stale-issue', expectedOverpayment: 5 }), /overpayment changed/)
  const issued = await record(issue)
  assert.equal(issued.amountCents, 1000)
  assert.equal((await bill()).paidAmount, 75)
  await record(issue)
  await assert.rejects(() => record({ ...issue, id: 'duplicate-issue' }), /No overpayment/)

  // Unpaid corrections lower the balance without inventing an account credit.
  await db.insert(schema.familySessionFees).values({ id: 'unpaid', familyId: 'unpaid-family', sessionId: 'fall', registrationFee: 85, classFees: 0, totalFee: 85, paidAmount: 0, dueDate: '2026-12-01' })
  const unpaidPreview = await previewFeeRecalculation('unpaid')
  assert.equal(unpaidPreview.after.totalFee, 0)
  const creditsBeforeUnpaid = (await rows(schema.familyFeeCredits)).length
  await record({ ...recalc, id: 'unpaid-recalc', feeId: 'unpaid', previewToken: unpaidPreview.token })
  const unpaid = (await rows(schema.familySessionFees)).find(row => row.id === 'unpaid')
  assert.equal(unpaid.totalFee, 0)
  assert.equal(unpaid.paidAmount, 0)
  assert.equal((await rows(schema.familyFeeCredits)).length, creditsBeforeUnpaid)

  // The audit insert participates in the same transaction as financial changes.
  await client.execute("CREATE TRIGGER reject_test_audit BEFORE INSERT ON fee_adjustments WHEN NEW.id = 'rollback-test' BEGIN SELECT RAISE(ABORT, 'test audit failure'); END")
  const beforeRollback = (await rows(schema.familyFeeCredits)).find(row => row.id === 'legacy').amount
  const paymentsBeforeRollback = (await rows(schema.feePayments)).length
  await assert.rejects(() => record({ ...refund, id: 'rollback-test', reference: 'ROLLBACK', creditId: 'legacy', amount: 1 }))
  assert.equal((await rows(schema.familyFeeCredits)).find(row => row.id === 'legacy').amount, beforeRollback)
  assert.equal((await rows(schema.feePayments)).length, paymentsBeforeRollback)
  await client.execute('DROP TRIGGER reject_test_audit')

  // Permissions cover previews, lists, and mutations.
  let auth = { error: 'Forbidden', status: 403 }
  const route = load('app/api/admin/fee-adjustments/route.ts', {
    ...mocks, '@/lib/fee-adjustments': adjustments,
    '@/lib/server-auth': { getAuthenticatedAdmin: async module => { assert.equal(module, 'payments'); return auth } }
  })
  assert.equal((await route.GET(new Request('http://localhost/api/admin/fee-adjustments'))).status, 403)
  assert.equal((await route.GET(new Request('http://localhost/api/admin/fee-adjustments?feeId=fee'))).status, 403)
  assert.equal((await route.POST(new Request('http://localhost/api/admin/fee-adjustments', { method: 'POST', body: '{}' }))).status, 403)
  auth = { session: { user: { id: 'admin' } } }
  const response = await route.GET(new Request('http://localhost/api/admin/fee-adjustments'))
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.ok(data.history.length)
  assert.equal(data.history[0].firstName, 'Admin')
  assert.equal(data.credits.length, 4)

  // Render the loaded UI, including legacy credits and before/after audit details.
  const uiStates = [
    data.bills, data.credits, data.history, 'family', 'fee', await previewFeeRecalculation('fee'),
    true, 'Correct exemption', 'ui-recalc', 'ui-refund',
    { creditId: 'legacy', amount: '5', method: 'paypal', reference: 'UI-REFUND', effectiveDate: '2026-12-07', reason: 'Requested refund' },
    false, false, '', ''
  ]
  let hook = 0
  const UI = load('app/components/FeeAdjustments.tsx', {
    react: { useEffect: () => {}, useState: () => [uiStates[hook++], () => {}] },
    './SearchSelect': load('app/components/SearchSelect.tsx')
  }).default
  const html = renderToStaticMarkup(React.createElement(UI, { onRecorded: () => {} }))
  assert.match(html, /Preview recalculation/)
  assert.match(html, /Apply recalculation/)
  assert.match(html, /Record completed refund/)
  assert.match(html, /Earlier exemption correction/)
  assert.match(html, /Admin Example/)
  assert.match(html, /Adjustment audit history/)
  assert.match(html, /Refund payment ID/)
  console.log('Fee adjustment previews, stale protection, audit snapshots, credit transfers, partial/full/legacy refunds, retry/reference protection, concurrent refunds, and permissions passed.')
} finally {
  client.close()
  secondClient.close()
  rmSync(directory, { recursive: true, force: true })
}
