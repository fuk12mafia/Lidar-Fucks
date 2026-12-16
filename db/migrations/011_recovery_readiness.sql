ALTER TABLE recovery_claims
  ADD COLUMN ownership_evidence_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN ownership_evidence_verified_at TIMESTAMPTZ,
  ADD COLUMN ownership_evidence_verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN balance_confirmed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN balance_confirmed_at TIMESTAMPTZ,
  ADD COLUMN balance_confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN release_authorized BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN release_authorized_at TIMESTAMPTZ,
  ADD COLUMN release_authorized_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN readiness_review_note TEXT;

ALTER TABLE recovery_claims
  ADD CONSTRAINT recovery_claims_release_requires_readiness
  CHECK (
    release_authorized = false
    OR (ownership_evidence_verified = true AND balance_confirmed = true)
  );
