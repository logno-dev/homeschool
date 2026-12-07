CREATE TABLE fee_adjustments (
  id text PRIMARY KEY NOT NULL,
  request_fingerprint text NOT NULL,
  action text NOT NULL,
  family_id text NOT NULL,
  session_id text,
  fee_id text,
  credit_id text,
  payment_id text,
  amount_cents integer NOT NULL,
  before_snapshot text NOT NULL,
  after_snapshot text NOT NULL,
  reason text NOT NULL,
  method text,
  reference text,
  effective_date text NOT NULL,
  recorded_by text NOT NULL,
  created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX idx_fee_adjustments_family ON fee_adjustments (family_id, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_fee_adjustments_refund_reference ON fee_adjustments (method, reference)
WHERE action = 'credit_refund' AND reference IS NOT NULL;
