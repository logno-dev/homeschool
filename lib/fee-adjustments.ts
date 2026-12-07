import { createHash, randomUUID } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { familySessionFees, familyFeeCredits, feeAdjustments, feePayments } from '@/lib/schema'
import { calculateFamilySessionFees } from '@/lib/fee-calculation'
import { previewClassCharges, syncClassCharges, type FeeTransaction } from '@/lib/class-fee-ledger'
import { createPaymentSnapshot } from '@/lib/payment-snapshots'

export class FeeAdjustmentError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

const cents = (amount: number) => Math.round(amount * 100)
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item
)).digest('hex')
const feeStatus = (paid: number, total: number) => paid >= total ? 'paid' : paid > 0 ? 'partial' : 'pending'

async function getFee(feeId: string, connection: Pick<FeeTransaction, 'select'>) {
  const [fee] = await connection.select().from(familySessionFees).where(eq(familySessionFees.id, feeId)).limit(1)
  if (!fee) throw new FeeAdjustmentError('Family session bill not found.', 404)
  return fee
}

export async function previewFeeRecalculation(feeId: string, connection: typeof db | FeeTransaction = db) {
  const before = await getFee(feeId, connection)
  const calculation = await calculateFamilySessionFees(before.sessionId, before.familyId, connection)
  const classFees = await previewClassCharges(before.sessionId, before.familyId, connection)
  const totalFee = (cents(calculation.registrationFee) + cents(classFees)) / 100
  const after = {
    registrationFee: calculation.registrationFee, classFees, totalFee,
    paidAmount: before.paidAmount, dueDate: calculation.dueDate,
    status: feeStatus(before.paidAmount, totalFee),
    overpaymentAmount: Math.max(0, cents(before.paidAmount) - cents(totalFee)) / 100
  }
  return {
    before, after, childrenCount: calculation.childrenCount,
    token: hash({ before, after, childrenCount: calculation.childrenCount })
  }
}

export interface FeeAdjustmentInput {
  id: string
  action: 'recalculate' | 'credit_issue' | 'credit_refund'
  reason: string
  feeId?: string
  previewToken?: string
  creditSurplus?: boolean
  expectedOverpayment?: number
  creditId?: string
  amount?: number
  method?: string
  reference?: string
  effectiveDate?: string
}

// The credit balance represents funds no longer allocated to a session bill.
// Refunding a credit must never reduce that bill's paidAmount a second time.
export async function recordFeeAdjustment(input: FeeAdjustmentInput, recordedBy: string) {
  if (!input || typeof input.id !== 'string' || !input.id.trim() || input.id.length > 200
    || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 5000
    || !['recalculate', 'credit_issue', 'credit_refund'].includes(input.action)
    || (input.creditSurplus !== undefined && typeof input.creditSurplus !== 'boolean')) {
    throw new FeeAdjustmentError('Provide a request ID, action, and reason.')
  }
  const reason = input.reason.trim()
  const fingerprint = hash({ ...input, reason, recordedBy })
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(feeAdjustments).where(eq(feeAdjustments.id, input.id)).limit(1)
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) throw new FeeAdjustmentError('This request ID was already used for another action.', 409)
      return existing
    }
    const now = new Date().toISOString()
    let fee: typeof familySessionFees.$inferSelect | null = null
    let credit: typeof familyFeeCredits.$inferSelect | null = null
    let before: unknown
    let amountCents = 0
    let paymentId: string | null = null
    let creditId: string | null = null
    let familyId: string
    let sessionId: string | null
    let effectiveDate = now.slice(0, 10)
    let method: string | null = null
    let reference: string | null = null

    if (input.action === 'credit_refund') {
      if (typeof input.creditId !== 'string' || !input.creditId) throw new FeeAdjustmentError('Select an account credit.')
      if (typeof input.method !== 'string' || typeof input.reference !== 'string' || typeof input.effectiveDate !== 'string') {
        throw new FeeAdjustmentError('Provide a refund method, reference, and date.')
      }
      amountCents = cents(input.amount ?? NaN)
      method = input.method || null
      reference = input.reference?.trim() || null
      effectiveDate = input.effectiveDate || ''
      if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || amountCents <= 0
        || Math.abs(input.amount * 100 - amountCents) > 0.00001
        || !['cash', 'check', 'paypal', 'wire'].includes(method || '') || !reference
        || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || Number.isNaN(Date.parse(effectiveDate))
        || new Date(effectiveDate).toISOString().slice(0, 10) !== effectiveDate) {
        throw new FeeAdjustmentError('Provide a positive amount with at most two decimal places, refund method, reference, and valid refund date.')
      }
      const [duplicate] = await tx.select({ id: feeAdjustments.id }).from(feeAdjustments).where(and(
        eq(feeAdjustments.action, 'credit_refund'), eq(feeAdjustments.method, method!), eq(feeAdjustments.reference, reference)
      )).limit(1)
      if (duplicate) throw new FeeAdjustmentError('That refund reference has already been recorded.', 409)
      const [found] = await tx.select().from(familyFeeCredits).where(eq(familyFeeCredits.id, input.creditId)).limit(1)
      if (!found || found.status !== 'available' || amountCents > cents(found.amount)) {
        throw new FeeAdjustmentError('Refund exceeds the unused account credit. Reload the balance before proceeding.', 409)
      }
      credit = found
      creditId = credit.id
      fee = credit.sourceFeeId ? await getFee(credit.sourceFeeId, tx) : null
      if (fee && fee.familyId !== credit.familyId) throw new FeeAdjustmentError('The credit and source bill do not belong to the same family.', 409)
      familyId = credit.familyId
      sessionId = fee?.sessionId || null
      before = { fee, credit }
      const remaining = (cents(credit.amount) - amountCents) / 100
      const updated = await tx.update(familyFeeCredits).set({
        amount: remaining, status: remaining === 0 ? 'refunded' : 'available', updatedAt: now
      }).where(and(eq(familyFeeCredits.id, credit.id), eq(familyFeeCredits.status, 'available'), eq(familyFeeCredits.amount, credit.amount))).returning()
      if (updated.length !== 1) throw new FeeAdjustmentError('Credit balance changed. Reload and try again.', 409)
      credit = updated[0]
      paymentId = randomUUID()
      await tx.insert(feePayments).values({
        id: paymentId, familySessionFeeId: fee?.id || null, familyId, sessionId,
        amount: -amountCents / 100, paymentMethod: `refund_${method}`, paymentDate: effectiveDate,
        notes: `Refund from account credit ${creditId}: ${reason} (Reference: ${reference}). Session bill allocation unchanged.`,
        billingSnapshot: await createPaymentSnapshot(tx, fee?.id), createdAt: now
      })
    } else {
      if (typeof input.feeId !== 'string' || !input.feeId) throw new FeeAdjustmentError('Select a family session bill.')
      fee = await getFee(input.feeId, tx)
      familyId = fee.familyId
      sessionId = fee.sessionId
      before = { fee, credit: null }
      if (input.action === 'recalculate') {
        const preview = await previewFeeRecalculation(fee.id, tx)
        if (input.previewToken !== preview.token) throw new FeeAdjustmentError('The bill, enrollment, or pricing changed. Preview again before applying.', 409)
        const classFees = await syncClassCharges(sessionId, familyId, tx)
        if (cents(classFees) !== cents(preview.after.classFees)) throw new FeeAdjustmentError('Class charges changed. Preview again.', 409)
        amountCents = cents(preview.after.totalFee) - cents(fee.totalFee)
        const surplus = preview.after.overpaymentAmount
        const [updated] = await tx.update(familySessionFees).set({
          registrationFee: preview.after.registrationFee, classFees, totalFee: preview.after.totalFee,
          status: preview.after.status, dueDate: preview.after.dueDate,
          overpaymentAmount: surplus,
          // Preserve an already resolved disposition when no new surplus exists.
          ...(surplus > 0 ? { overpaymentStatus: 'pending', overpaymentResolvedAt: null, overpaymentResolvedBy: null, overpaymentResolutionNotes: null } : {}),
          calculatedAt: now, updatedAt: now
        }).where(eq(familySessionFees.id, fee.id)).returning()
        fee = updated
      }
      if (input.action === 'credit_issue' || input.creditSurplus) {
        const surplusCents = Math.max(0, cents(fee.paidAmount) - cents(fee.totalFee))
        if (!surplusCents && input.action === 'credit_issue') throw new FeeAdjustmentError('No overpayment remains to transfer to credit.', 409)
        if (input.action === 'credit_issue' && (typeof input.expectedOverpayment !== 'number'
          || !Number.isFinite(input.expectedOverpayment) || cents(input.expectedOverpayment) !== surplusCents)) {
          throw new FeeAdjustmentError('The overpayment changed. Reload the bill before transferring credit.', 409)
        }
        if (surplusCents > 0) {
          creditId = randomUUID()
          const [created] = await tx.insert(familyFeeCredits).values({
            id: creditId, familyId, sourceFeeId: fee.id, amount: surplusCents / 100,
            status: 'available', notes: reason, createdAt: now, updatedAt: now
          }).returning()
          credit = created
          const [updated] = await tx.update(familySessionFees).set({
            paidAmount: fee.totalFee, status: 'paid', overpaymentAmount: 0,
            overpaymentStatus: 'credit', overpaymentResolvedAt: now, overpaymentResolvedBy: recordedBy,
            overpaymentResolutionNotes: reason, updatedAt: now
          }).where(eq(familySessionFees.id, fee.id)).returning()
          fee = updated
          if (input.action === 'credit_issue') amountCents = surplusCents
        }
      }
    }
    const [audit] = await tx.insert(feeAdjustments).values({
      id: input.id, requestFingerprint: fingerprint, action: input.action,
      familyId, sessionId, feeId: fee?.id || null, creditId, paymentId, amountCents,
      beforeSnapshot: JSON.stringify(before), afterSnapshot: JSON.stringify({ fee, credit }),
      reason, method, reference, effectiveDate, recordedBy, createdAt: now
    }).returning()
    return audit
  })
}
