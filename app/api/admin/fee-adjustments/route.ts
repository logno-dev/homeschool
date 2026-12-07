import { NextResponse } from 'next/server'
import { desc, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { families, familySessionFees, familyFeeCredits, sessions, users, feeAdjustments } from '@/lib/schema'
import { getAuthenticatedAdmin } from '@/lib/server-auth'
import { FeeAdjustmentError, previewFeeRecalculation, recordFeeAdjustment } from '@/lib/fee-adjustments'

function failure(error: unknown) {
  if (error instanceof FeeAdjustmentError) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error('Fee adjustment failed:', error)
  const message = error instanceof Error ? `${error.message} ${String(error.cause || '')}` : String(error)
  if (message.includes('no such table: fee_adjustments')) {
    return NextResponse.json({ error: 'Apply the fee adjustment audit migration before using this screen.' }, { status: 503 })
  }
  return NextResponse.json({ error: 'Unable to process fee adjustments. Reload balances and retry the same action.' }, { status: 500 })
}

export async function GET(request: Request) {
  const auth = await getAuthenticatedAdmin('payments')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const feeId = new URL(request.url).searchParams.get('feeId')
    if (feeId) return NextResponse.json(await db.transaction(tx => previewFeeRecalculation(feeId, tx)))
    const [bills, credits, history] = await Promise.all([
      db.select({ fee: familySessionFees, familyName: families.name, sessionName: sessions.name })
        .from(familySessionFees).leftJoin(families, eq(familySessionFees.familyId, families.id))
        .leftJoin(sessions, eq(familySessionFees.sessionId, sessions.id)).orderBy(desc(familySessionFees.updatedAt)),
      db.select({ credit: familyFeeCredits, familyName: families.name, sessionName: sessions.name })
        .from(familyFeeCredits).leftJoin(families, eq(familyFeeCredits.familyId, families.id))
        .leftJoin(familySessionFees, eq(familyFeeCredits.sourceFeeId, familySessionFees.id))
        .leftJoin(sessions, eq(familySessionFees.sessionId, sessions.id)).orderBy(desc(familyFeeCredits.createdAt)),
      db.select({ audit: feeAdjustments, familyName: families.name, sessionName: sessions.name, firstName: users.firstName, lastName: users.lastName })
        .from(feeAdjustments).leftJoin(families, eq(feeAdjustments.familyId, families.id))
        .leftJoin(sessions, eq(feeAdjustments.sessionId, sessions.id)).leftJoin(users, eq(feeAdjustments.recordedBy, users.id))
        .orderBy(desc(feeAdjustments.createdAt))
    ])
    return NextResponse.json({ bills, credits, history })
  } catch (error) { return failure(error) }
}

export async function POST(request: Request) {
  const auth = await getAuthenticatedAdmin('payments')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  try {
    const input = await request.json()
    const audit = await recordFeeAdjustment(input, auth.session.user.id)
    return NextResponse.json({ success: true, audit })
  } catch (error) { return failure(error) }
}
