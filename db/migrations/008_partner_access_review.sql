ALTER TABLE users
  ADD COLUMN partner_access_approved BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN partner_access_reviewed_at TIMESTAMPTZ,
  ADD COLUMN partner_access_reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN partner_access_review_note TEXT;

UPDATE users
SET partner_access_approved = false
WHERE role IN ('property_manager', 'law_enforcement');

DELETE FROM auth_sessions
WHERE user_id IN (
  SELECT id FROM users WHERE role IN ('property_manager', 'law_enforcement')
);

CREATE INDEX users_partner_access_review_idx
  ON users (partner_access_approved, created_at DESC)
  WHERE role IN ('property_manager', 'law_enforcement');
