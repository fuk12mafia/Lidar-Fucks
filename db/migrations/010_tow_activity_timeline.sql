CREATE TABLE tow_activity_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tow_event_id UUID NOT NULL REFERENCES tow_events(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('tow_recorded', 'status_changed')),
  from_status release_status,
  to_status release_status,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (event_type = 'tow_recorded' AND from_status IS NULL)
    OR (event_type = 'status_changed' AND from_status IS NOT NULL AND to_status IS NOT NULL)
  )
);

CREATE INDEX tow_activity_company_tow_created_idx
  ON tow_activity_events (company_id, tow_event_id, created_at DESC);

INSERT INTO tow_activity_events (tow_event_id, company_id, actor_id, event_type, created_at)
SELECT id, company_id, created_by, 'tow_recorded', created_at
FROM tow_events;
