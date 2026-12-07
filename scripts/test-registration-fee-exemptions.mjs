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

const require = createRequire(import.meta.url)
function load(path, mocks = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  })
  const module = { exports: {} }
  vm.runInNewContext(outputText, { module, exports: module.exports, require: name => mocks[name] ?? require(name) })
  return module.exports
}

const directory = mkdtempSync(join(tmpdir(), 'dvclc-fee-exemptions-'))
const client = createClient({ url: pathToFileURL(join(directory, 'test.db')).href })
const schema = load('lib/schema.ts')
const db = drizzle(client, { schema })
const mocks = { '@/lib/db': { db }, '@/lib/schema': schema }
mocks['@/lib/session-fee-rules'] = load('lib/session-fee-rules.ts')
mocks['@/lib/class-fee-ledger'] = load('lib/class-fee-ledger.ts', mocks)
const { calculateFamilySessionFees, createOrUpdateFamilySessionFee } = load('lib/fee-calculation.ts', mocks)
const { getFinancialLineItems } = load('lib/financial-line-items.ts', mocks)

try {
  const dialect = new SQLiteSyncDialect()
  for (const table of [schema.children, schema.classRegistrations, schema.schedules, schema.classTeachingRequests, schema.sessionFeeConfigs, schema.familyClassCharges, schema.familySessionFees]) {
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

  await client.execute("INSERT INTO children (id, first_name) VALUES ('one', 'One'), ('two', 'Two'), ('three', 'Three'), ('exempt-only', 'Exempt')")
  await client.execute("INSERT INTO class_teaching_requests (id, class_name, fee_amount, registration_fee_exempt) VALUES ('regular', 'Regular', 0, 0), ('exempt', 'Exempt', 0, 1), ('exempt-materials', 'Exempt with materials', 12.50, 1)")
  await client.execute("INSERT INTO schedules (id, class_teaching_request_id) VALUES ('regular', 'regular'), ('regular-again', 'regular'), ('exempt', 'exempt'), ('exempt-materials', 'exempt-materials')")
  const tiers = [
    { minChildren: 1, maxChildren: 1, fee: 100 },
    { minChildren: 2, maxChildren: 2, fee: 150 },
    { minChildren: 3, maxChildren: 3, fee: 175 },
    { minChildren: 4, maxChildren: null, fee: 200 }
  ]
  await db.insert(schema.sessionFeeConfigs).values({
    id: 'config', sessionId: 'fall', firstChildFee: 100, additionalChildFee: 25,
    pricingRules: JSON.stringify(tiers), dueDate: '2026-10-01'
  })
  const add = async (id, childId, scheduleId, status = 'registered', familyId = 'family', sessionId = 'fall') => {
    await db.insert(schema.classRegistrations).values({ id, childId, scheduleId, status, familyId, sessionId, registeredBy: 'guardian' })
  }
  for (const child of ['one', 'two', 'three']) {
    await add(child, child, 'regular')
    await add(`${child}-exempt`, child, 'exempt')
  }
  await add('fourth', 'exempt-only', 'exempt')
  await add('fourth-materials', 'exempt-only', 'exempt-materials')
  await add('duplicate-period', 'one', 'regular-again')
  for (const status of ['waitlisted', 'hold', 'pending', 'cancelled']) {
    await add(`ignored-${status}`, 'exempt-only', 'regular', status)
  }
  await add('other-family', 'exempt-only', 'regular', 'registered', 'another-family')
  await add('other-session', 'exempt-only', 'regular', 'registered', 'family', 'spring')

  let calculation = await calculateFamilySessionFees('fall', 'family')
  assert.equal(calculation.childrenCount, 3, 'Four children with one exempt-only child must use the three-child rate')
  assert.equal(calculation.registrationFee, 175)
  assert.equal(calculation.classFees, 12.5, 'Registration exemptions do not waive separate materials fees')
  await createOrUpdateFamilySessionFee('fall', 'family')
  let [fee] = await db.select().from(schema.familySessionFees)
  assert.equal(fee.registrationFee, 175)
  assert.equal(fee.totalFee, 187.5)
  const items = await getFinancialLineItems(fee)
  assert.match(items[0].description, /3 children/)
  assert.match(items[0].description, /1 child enrolled only in registration-exempt classes excluded/)
  assert.equal(items.reduce((sum, item) => sum + item.amount, 0), fee.totalFee)

  await add('mixed-fourth', 'exempt-only', 'regular')
  calculation = await calculateFamilySessionFees('fall', 'family')
  assert.equal(calculation.childrenCount, 4, 'One non-exempt enrollment makes a child billable, even with exempt classes')
  assert.equal(calculation.registrationFee, 200)
  await createOrUpdateFamilySessionFee('fall', 'family')
  ;[fee] = await db.select().from(schema.familySessionFees)
  assert.equal(fee.totalFee, 212.5)

  await db.delete(schema.classRegistrations).where(eq(schema.classRegistrations.id, 'mixed-fourth'))
  await db.update(schema.sessionFeeConfigs).set({ pricingRules: '[]' })
  calculation = await calculateFamilySessionFees('fall', 'family')
  assert.equal(calculation.childrenCount, 3)
  assert.equal(calculation.registrationFee, 150, 'Legacy pricing must exclude exempt-only children too')

  await client.execute("UPDATE class_teaching_requests SET registration_fee_exempt = 1")
  for (const pricingRules of ['[]', JSON.stringify(tiers)]) {
    await db.update(schema.sessionFeeConfigs).set({ pricingRules })
    calculation = await calculateFamilySessionFees('fall', 'family')
    assert.equal(calculation.childrenCount, 0)
    assert.equal(calculation.registrationFee, 0, 'An exempt-only family owes no registration fee')
    assert.equal(calculation.totalFee, 12.5)
    await createOrUpdateFamilySessionFee('fall', 'family')
    ;[fee] = await db.select().from(schema.familySessionFees)
    assert.equal(fee.registrationFee, 0, 'Recalculation must update the stored fee, not just the estimate')
    assert.equal(fee.totalFee, 12.5)
  }
  const empty = await calculateFamilySessionFees('fall', 'empty-family')
  assert.equal(empty.registrationFee, 0)
  assert.equal(empty.totalFee, 0)
  console.log('Registration fee exemptions passed: family tiers, legacy pricing, mixed enrollments, exempt-only families, stored totals, and invoice descriptions.')
} finally {
  client.close()
  rmSync(directory, { recursive: true, force: true })
}
