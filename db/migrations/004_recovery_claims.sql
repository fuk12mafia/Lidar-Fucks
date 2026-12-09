CREATE TYPE recovery_claim_status AS ENUM (
  'submitted',
  'needs_evidence',
  'approved',
  'rejected'
);

CREATE TABLE recovery_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_number TEXT NOT NULL UNIQUE,
  tow_event_id UUID NOT NULL REFERENCES tow_events(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  claimant_name TEXT NOT NULL,
  claimant_email TEXT NOT NULL,
  claimant_phone TEXT,
  relationship TEXT NOT NULL,
  ownership_attestation BOOLEAN NOT NULL DEFAULT false,
  evidence_reference TEXT,
  status recovery_claim_status NOT NULL DEFAULT 'submitted',
  review_note TEXT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  CHECK (ownership_attestation = true)
);

CREATE INDEX recovery_claims_company_status_idx
  ON recovery_claims (company_id, status, created_at DESC);
CREATE INDEX recovery_claims_tow_idx ON recovery_claims (tow_event_id, created_at DESC);
