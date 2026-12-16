CREATE TABLE recovery_claim_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES recovery_claims(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  notification_type TEXT NOT NULL
    CHECK (notification_type IN ('needs_evidence', 'approved', 'rejected', 'payment_ready', 'payment_paid')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (claim_id, notification_type)
);

CREATE INDEX recovery_claim_notifications_delivery_idx
  ON recovery_claim_notifications (status, next_attempt_at, created_at);
