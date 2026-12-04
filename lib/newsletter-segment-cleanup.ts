import 'server-only'

import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { newsletters } from '@/lib/schema'
import { deleteNewsletterSegment, getNewsletterBroadcast } from '@/lib/email'

// The local "sent" state can mean accepted/queued. Never delete the audience
// until Resend confirms the broadcast has finished sending.
export async function cleanupSentNewsletterSegments() {
  const candidates = await db.select({
    id: newsletters.id,
    segmentId: newsletters.resendSegmentId,
    broadcastId: newsletters.resendBroadcastId
  }).from(newsletters).where(and(
    eq(newsletters.status, 'sent'),
    isNotNull(newsletters.resendSegmentId),
    isNotNull(newsletters.resendBroadcastId)
  ))
  let cleaned = 0
  let pending = 0
  const errors: string[] = []
  for (const [index, candidate] of candidates.entries()) {
    if (index) await new Promise(resolve => setTimeout(resolve, 550))
    try {
      const broadcast = await getNewsletterBroadcast(candidate.broadcastId!)
      if (broadcast.status !== 'sent') {
        pending += 1
        continue
      }
      await new Promise(resolve => setTimeout(resolve, 550))
      await deleteNewsletterSegment(candidate.segmentId!)
      // Keep the broadcast ID and recipient history for delivery reporting.
      await db.update(newsletters).set({ resendSegmentId: null }).where(and(
        eq(newsletters.id, candidate.id),
        eq(newsletters.resendSegmentId, candidate.segmentId!)
      ))
      cleaned += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown segment cleanup error'
      console.error(`Newsletter segment cleanup failed for ${candidate.id}:`, error)
      errors.push(`${candidate.id}: ${message}`)
    }
  }
  return { cleaned, pending, errors }
}
