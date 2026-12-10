'use client'

import { useEffect, useState } from 'react'
import SearchSelect from './SearchSelect'

interface Bill {
  id: string; familyId: string; sessionId: string; registrationFee: number; classFees: number
  totalFee: number; paidAmount: number; status: string; dueDate: string; overpaymentAmount: number
}
interface Credit {
  id: string; familyId: string; sourceFeeId: string | null; amount: number; status: string
  notes: string | null; createdAt: string
}
interface BillRow { fee: Bill; familyName: string | null; sessionName: string | null }
interface CreditRow { credit: Credit; familyName: string | null; sessionName: string | null }
interface Snapshot { fee: Bill | null; credit: Credit | null }
interface AuditRow {
  audit: {
    id: string; action: string; familyId: string; sessionId: string | null; feeId: string | null
    creditId: string | null; paymentId: string | null; amountCents: number; reason: string
    beforeSnapshot: string; afterSnapshot: string; method: string | null; reference: string | null
    effectiveDate: string; recordedBy: string; createdAt: string
  }
  familyName: string | null; sessionName: string | null; firstName: string | null; lastName: string | null
}
interface Preview {
  before: Bill
  after: Pick<Bill, 'registrationFee' | 'classFees' | 'totalFee' | 'paidAmount' | 'status' | 'dueDate' | 'overpaymentAmount'>
  childrenCount: number; token: string
}
const money = (amount: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount)
const field = 'mt-1 block w-full rounded-lg border border-gray-300 p-2 text-base text-gray-900'
const button = 'rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50'

function AuditDetails({ row }: { row: AuditRow }) {
  const before = JSON.parse(row.audit.beforeSnapshot) as Snapshot
  const after = JSON.parse(row.audit.afterSnapshot) as Snapshot
  return <details className="rounded-lg border border-gray-200 bg-white p-4">
    <summary className="cursor-pointer text-sm font-medium">
      {row.familyName || row.audit.familyId} · {row.sessionName || 'Account'} · {row.audit.action.replaceAll('_', ' ')} · {money(row.audit.amountCents / 100)}
      <span className="mt-1 block text-xs font-normal text-gray-500">Recorded {new Date(row.audit.createdAt).toLocaleString()} by {[row.firstName, row.lastName].filter(Boolean).join(' ') || row.audit.recordedBy}</span>
    </summary>
    <p className="mt-3 whitespace-pre-wrap text-sm">{row.audit.reason}</p>
    <p className="mt-2 text-xs text-gray-600">Effective date: {row.audit.effectiveDate}{row.audit.method && ` · ${row.audit.method}`}{row.audit.reference && ` · Reference: ${row.audit.reference}`}</p>
    <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm">
      <thead><tr><th className="p-2">Recorded value</th><th className="p-2">Before</th><th className="p-2">After</th></tr></thead>
      <tbody>
        {(['registrationFee', 'classFees', 'totalFee', 'paidAmount', 'overpaymentAmount'] as const).map(key => <tr key={key}>
          <th className="p-2 font-normal">{{ registrationFee: 'Registration fee', classFees: 'Class fees', totalFee: 'Bill total', paidAmount: 'Allocated payments', overpaymentAmount: 'Unresolved overpayment' }[key]}</th>
          <td className="p-2">{before.fee ? money(before.fee[key]) : '—'}</td><td className="p-2">{after.fee ? money(after.fee[key]) : '—'}</td>
        </tr>)}
        <tr><th className="p-2 font-normal">Linked credit balance</th><td className="p-2">{money(before.credit?.amount || 0)}</td><td className="p-2">{money(after.credit?.amount || 0)}</td></tr>
      </tbody>
    </table></div>
    <dl className="mt-3 space-y-1 break-all text-xs text-gray-500">
      <div>Audit ID: {row.audit.id}</div><div>Bill ID: {row.audit.feeId || 'None'}</div>
      {row.audit.creditId && <div>Credit ID: {row.audit.creditId}</div>}
      {row.audit.paymentId && <div>Refund payment ID: {row.audit.paymentId}</div>}
    </dl>
  </details>
}

export default function FeeAdjustments({ onRecorded }: { onRecorded: () => void }) {
  const [bills, setBills] = useState<BillRow[]>([])
  const [credits, setCredits] = useState<CreditRow[]>([])
  const [history, setHistory] = useState<AuditRow[]>([])
  const [familyId, setFamilyId] = useState('')
  const [feeId, setFeeId] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [creditSurplus, setCreditSurplus] = useState(true)
  const [reason, setReason] = useState('')
  const [requestId, setRequestId] = useState('')
  const [refundId, setRefundId] = useState('')
  const [refund, setRefund] = useState({ creditId: '', amount: '', method: 'paypal', reference: '', effectiveDate: '', reason: '' })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const selected = bills.find(row => row.fee.id === feeId)
  const selectedCredit = credits.find(row => row.credit.id === refund.creditId)
  const families = Array.from(new Map([
    ...bills.map(row => [row.fee.familyId, row.familyName || row.fee.familyId] as const),
    ...credits.map(row => [row.credit.familyId, row.familyName || row.credit.familyId] as const)
  ]).entries()).sort((a, b) => a[1].localeCompare(b[1]))

  const load = async () => {
    const response = await fetch('/api/admin/fee-adjustments', { cache: 'no-store' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Unable to load fee adjustments')
    setBills(data.bills); setCredits(data.credits); setHistory(data.history)
  }
  useEffect(() => {
    void load().catch(error => setError(error.message)).finally(() => setLoading(false))
  }, [])

  const previewBill = async () => {
    setSaving(true); setError(''); setSuccess(''); setPreview(null)
    try {
      const response = await fetch(`/api/admin/fee-adjustments?feeId=${encodeURIComponent(feeId)}`, { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Unable to preview fees')
      setPreview(data); setRequestId(crypto.randomUUID())
    } catch (error) { setError(error instanceof Error ? error.message : 'Unable to preview fees') }
    finally { setSaving(false) }
  }

  const record = async (body: object, message: string) => {
    if (saving) return
    setSaving(true); setError(''); setSuccess('')
    try {
      const response = await fetch('/api/admin/fee-adjustments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Unable to record adjustment')
      setPreview(null); setReason(''); setRequestId(crypto.randomUUID())
      setRefund({ creditId: '', amount: '', method: 'paypal', reference: '', effectiveDate: '', reason: '' })
      setSuccess(message)
      await load()
      onRecorded()
    } catch (error) { setError(error instanceof Error ? error.message : 'Unable to record adjustment') }
    finally { setSaving(false) }
  }

  return <div className="space-y-6 text-gray-900">
    <section className="rounded-xl border bg-white p-6">
      <h2 className="text-lg font-semibold">Fee adjustments & account credits</h2>
      <p className="mt-2 text-sm text-gray-600">Preview current enrollment and pricing before changing a bill. Every action requires a reason and preserves before/after records, the admin, and linked credits or refunds. Existing payment snapshots are not rewritten.</p>
      <p className="mt-2 text-sm text-gray-600">Recalculation uses current registration pricing and the class-charge ledger. Dropped-class fees and recorded refunds remain governed by Class Refunds; changing a class price does not overwrite an existing class charge.</p>
      <SearchSelect className="mt-4 font-medium" label="Family" disabled={saving || loading} value={familyId}
        placeholder="Search families…"
        options={[{ value: '', label: 'All families — choose one to adjust a bill' }, ...families.map(([id, name]) => ({ value: id, label: name }))]}
        onChange={nextFamilyId => {
          setFamilyId(nextFamilyId); setFeeId(''); setPreview(null); setReason(''); setRefund({ ...refund, creditId: '' }); setError(''); setSuccess('')
        }} />
    </section>
    {error && <p role="alert" className="rounded-lg bg-red-50 p-4 text-red-800">{error} <button type="button" disabled={saving} onClick={() => { setError(''); void load().catch(error => setError(error.message)) }} className="underline">Reload balances</button></p>}
    {success && <p role="status" className="rounded-lg bg-green-50 p-4 text-green-800">{success}</p>}
    {loading ? <p role="status">Loading bills, credits, and adjustment history…</p> : <>
      {familyId && <section className="rounded-xl border bg-white p-6">
        <h3 className="font-semibold">Recalculate a session bill</h3>
        <fieldset disabled={saving} className="mt-4 space-y-4">
          <label className="block text-sm">Session bill<select className={field} value={feeId} onChange={event => {
            setFeeId(event.target.value); setPreview(null); setRequestId(crypto.randomUUID()); setError(''); setSuccess('')
          }}><option value="">Choose a bill</option>{bills.filter(row => row.fee.familyId === familyId).map(row => <option key={row.fee.id} value={row.fee.id}>{row.sessionName || row.fee.sessionId} · {money(row.fee.totalFee)} · {row.fee.status}</option>)}</select></label>
          {selected && <p className="text-sm text-gray-600">Currently allocated payments: {money(selected.fee.paidAmount)} · Amount due: {money(Math.max(0, selected.fee.totalFee - selected.fee.paidAmount))}</p>}
          <button type="button" disabled={!feeId || saving} onClick={previewBill} className={button}>Preview recalculation</button>
          {preview && <div className="rounded-lg bg-blue-50 p-4">
            <p className="text-sm font-medium">{preview.childrenCount} student{preview.childrenCount === 1 ? '' : 's'} subject to registration fees</p>
            <table className="mt-3 w-full text-left text-sm"><thead><tr><th className="py-2">Fees</th><th>Current</th><th>Recalculated</th></tr></thead><tbody>
              {(['registrationFee', 'classFees', 'totalFee'] as const).map(key => <tr key={key}><th className="py-2 font-normal">{{ registrationFee: 'Registration', classFees: 'Class fees', totalFee: 'Total' }[key]}</th><td>{money(preview.before[key])}</td><td>{money(preview.after[key])}</td></tr>)}
            </tbody></table>
            <p className="mt-3 text-sm">New amount due: {money(Math.max(0, preview.after.totalFee - preview.after.paidAmount))} · Overpayment: {money(preview.after.overpaymentAmount)}</p>
            <p className="mt-2 text-sm">Due date: {preview.before.dueDate} → {preview.after.dueDate}</p>
            {preview.after.overpaymentAmount > 0 && <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={creditSurplus} onChange={event => setCreditSurplus(event.target.checked)} />Move the overpayment to available account credit (no cash returned)</label>}
            <label className="mt-4 block text-sm font-medium">Reason for recalculation<textarea required className={field} value={reason} onChange={event => setReason(event.target.value)} /></label>
            <button type="button" disabled={saving || !reason.trim()} className={`${button} mt-3`} onClick={() => {
              void record({ id: requestId, action: 'recalculate', feeId, previewToken: preview.token, creditSurplus, reason }, 'Recalculation recorded. Any selected overpayment was transferred to account credit; no money was refunded.')
            }}>{saving ? 'Applying…' : 'Apply recalculation'}</button>
          </div>}
          {selected && selected.fee.paidAmount > selected.fee.totalFee && !preview && <form className="rounded-lg bg-amber-50 p-4" onSubmit={event => {
            event.preventDefault(); void record({ id: requestId, action: 'credit_issue', feeId, reason, expectedOverpayment: selected.fee.paidAmount - selected.fee.totalFee }, 'Overpayment transferred to available credit. No cash refund issued.')
          }}>
            <p className="text-sm">Existing overpayment: {money(selected.fee.paidAmount - selected.fee.totalFee)}</p>
            <label className="mt-3 block text-sm">Reason for holding as credit<textarea required value={reason} onChange={event => setReason(event.target.value)} className={field} /></label>
            <button type="submit" disabled={saving || !reason.trim()} className={`${button} mt-3`}>Move overpayment to account credit</button>
          </form>}
        </fieldset>
      </section>}
      <section className="rounded-xl border bg-white p-6">
        <h3 className="font-semibold">Account credits</h3>
        <p className="mt-2 text-sm text-gray-600">Only unused credit can be refunded. Issue money externally first, then record it here. Partial refunds leave the rest available; the session bill is not reduced again.</p>
        <div className="mt-4 space-y-3">{credits.filter(row => !familyId || row.credit.familyId === familyId).map(row => <div key={row.credit.id} className="rounded-lg border p-4 text-sm">
          <p className="font-medium">{row.familyName} · {row.sessionName || 'Account'} · {money(row.credit.amount)} {row.credit.status === 'available' ? 'available' : row.credit.status}</p>
          <p className="mt-1 whitespace-pre-wrap text-gray-600">{row.credit.notes}</p>
          <p className="mt-1 break-all text-xs text-gray-500">Created {new Date(row.credit.createdAt).toLocaleString()} · Credit ID: {row.credit.id}</p>
          {row.credit.status === 'available' && row.credit.amount > 0 && <button type="button" disabled={saving} className="mt-3 font-medium text-blue-700 underline" onClick={() => {
            setRefundId(crypto.randomUUID()); setRefund({ creditId: row.credit.id, amount: row.credit.amount.toFixed(2), method: 'paypal', reference: '', effectiveDate: new Date().toISOString().slice(0, 10), reason: '' }); setError(''); setSuccess('')
          }}>Record refund from this credit</button>}
        </div>)}</div>
        {!credits.some(row => !familyId || row.credit.familyId === familyId) && <p className="mt-4 text-sm text-gray-500">No account credits found.</p>}
        {selectedCredit && <form className="mt-6 rounded-lg border border-blue-200 p-4" onSubmit={event => {
          event.preventDefault(); void record({ ...refund, amount: Number(refund.amount), id: refundId, action: 'credit_refund' }, 'Refund recorded in payment history and deducted from the account credit. The session bill is unchanged.')
        }}><h4 className="font-semibold">Record completed refund — {selectedCredit.familyName}</h4>
          <fieldset disabled={saving} className="mt-3 grid gap-4 sm:grid-cols-2">
            <label className="text-sm">Refund amount<input required type="number" step="0.01" min="0.01" max={selectedCredit.credit.amount} value={refund.amount} onChange={event => setRefund({ ...refund, amount: event.target.value })} className={field} /></label>
            <label className="text-sm">Method<select value={refund.method} onChange={event => setRefund({ ...refund, method: event.target.value })} className={field}>{['paypal', 'cash', 'check', 'wire'].map(method => <option key={method} value={method}>{method}</option>)}</select></label>
            <label className="text-sm">Refund date<input required type="date" value={refund.effectiveDate} onChange={event => setRefund({ ...refund, effectiveDate: event.target.value })} className={field} /></label>
            <label className="text-sm">Refund reference / receipt number<input required value={refund.reference} onChange={event => setRefund({ ...refund, reference: event.target.value })} className={field} /></label>
            <label className="text-sm sm:col-span-2">Reason / notes<textarea required value={refund.reason} onChange={event => setRefund({ ...refund, reason: event.target.value })} className={field} /></label>
            <div className="flex gap-3 sm:col-span-2"><button type="submit" className={button}>{saving ? 'Recording…' : 'Record completed refund'}</button><button type="button" onClick={() => setRefund({ ...refund, creditId: '' })}>Cancel</button></div>
          </fieldset>
        </form>}
      </section>
      <section><h3 className="mb-3 font-semibold">Adjustment audit history</h3>
        <p className="mb-3 text-sm text-gray-600">History begins with this feature. Older credits remain visible above, with their original notes; no historical admin identity or adjustment snapshot is invented.</p>
        <div className="space-y-3">{history.filter(row => !familyId || row.audit.familyId === familyId).map(row => <AuditDetails key={row.audit.id} row={row} />)}</div>
        {!history.some(row => !familyId || row.audit.familyId === familyId) && <p className="text-sm text-gray-500">No adjustments recorded yet.</p>}
      </section>
    </>}
  </div>
}
