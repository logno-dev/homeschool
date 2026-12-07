# Fee adjustments and account credits

## Deployment

Apply `drizzle/0071_fee_adjustment_audit.sql` through the project's normal
Drizzle migration process before using the new screen. The migration adds an
audit table and indexes; it does not recalculate bills, alter payments, or
create/refund credits.

## Recalculate an existing bill

1. Open **Admin → Payments → Fee Adjustments & Credits**.
2. Select the family and session bill, then **Preview recalculation**.
3. Review registration fees, class fees, total, due date, and any overpayment.
4. Enter a reason. If desired, leave **Move the overpayment to available
   account credit** checked.
5. Choose **Apply recalculation**.

Only students enrolled in at least one non-exempt class count toward the
registration fee. Pricing is taken from the current session configuration.
Class fees use the existing charge ledger, including retained charges and
recorded refunds. Existing class-charge prices are not overwritten by a later
class-price edit. Use **Class Refunds** for dropped-class charge decisions.

Previews do not save charges. If the billed amounts, enrollment count, or
calculated results change before confirmation, a fresh preview is required.
Recalculation does not send email or modify original payment snapshots.

An unpaid bill is reduced directly. A paid bill can have its surplus moved to
credit, reducing the amount allocated to the session bill while keeping the
original payment record. Alternatively, leave the overpayment unresolved and
transfer it using **Move overpayment to account credit** later.

## Record a refund from credit

1. Find the family's available credit, including credits issued before this UI.
2. Issue the refund outside the application, such as in PayPal.
3. Choose **Record refund from this credit**.
4. Enter the amount, method, date, refund reference/receipt number, and reason.
5. Choose **Record completed refund**.

This records a completed refund; it does not transfer money. Only unused
credit can be refunded, including partial amounts. The unused balance remains
available. A fully refunded credit is marked refunded. Credits already applied
to another bill are not available to refund.

Recording a credit refund creates a negative payment-history entry and reduces
the credit, not the session bill's paid amount (the refunded funds were already
removed from that bill when credit was issued).

## Traceability and safeguards

Every new admin action is recorded in `fee_adjustments`, with:

- Admin identity, recording timestamp, effective date, and required reason.
- Before/after bill and linked credit snapshots.
- Linked family, session, bill, credit, and refund-payment IDs.
- Refund method and external reference where applicable.

Audit history is append-only through the API. Request IDs protect against
retries, refund references cannot be recorded twice in this workflow, and
transactions prevent concurrent refunds from overdrawing a credit.

Older credits retain their original notes and creation timestamps. The UI
does not invent historical snapshots or admin attribution for earlier manual
corrections. Future actions on those credits are audited normally.

Run regression tests with `npm run test:fee-adjustments`.
