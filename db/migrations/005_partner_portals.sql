CREATE TYPE property_request_status AS ENUM (
  'submitted',
  'accepted',
  'declined',
  'completed'
);

CREATE TABLE property_tow_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  property_name TEXT NOT NULL,
  property_address TEXT NOT NULL,
  license_plate TEXT NOT NULL,
  registration_state CHAR(2) NOT NULL,
  vin TEXT,
  incident_date DATE NOT NULL,
  reason TEXT NOT NULL,
  status property_request_status NOT NULL DEFAULT 'submitted',
  review_note TEXT,
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at TIMESTAMPTZ
);

CREATE INDEX property_requests_company_status_idx
  ON property_tow_requests (company_id, status, created_at DESC);
