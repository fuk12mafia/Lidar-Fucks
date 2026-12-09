CREATE TYPE fraud_event_status AS ENUM ('open', 'investigating', 'cleared', 'confirmed');

CREATE TABLE fraud_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  tow_event_id UUID REFERENCES tow_events(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (severity IN ('low', 'medium', 'high')),
  status fraud_event_status NOT NULL DEFAULT 'open',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ
);

CREATE INDEX fraud_events_status_created_idx
  ON fraud_events (status, created_at DESC);
CREATE INDEX fraud_events_company_status_idx
  ON fraud_events (company_id, status, created_at DESC);
