ALTER TABLE recovery_claims
  ADD COLUMN release_balance_cents INTEGER
    CHECK (release_balance_cents IS NULL OR release_balance_cents BETWEEN 1 AND 100000000);

CREATE TABLE recovery_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL UNIQUE REFERENCES recovery_claims(id) ON DELETE CASCADE,
  tow_event_id UUID NOT NULL REFERENCES tow_events(id) ON DELETE RESTRICT,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ
);

CREATE INDEX recovery_payments_company_status_idx
  ON recovery_payments (company_id, status, created_at DESC);
