CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE company_status AS ENUM ('pending', 'approved', 'rejected', 'suspended');
CREATE TYPE account_role AS ENUM (
  'company_owner',
  'dispatcher',
  'driver',
  'property_manager',
  'law_enforcement',
  'administrator'
);
CREATE TYPE release_status AS ENUM ('awaiting_payment', 'ready_for_pickup', 'released');

CREATE TABLE companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  status company_status NOT NULL DEFAULT 'pending',
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ
);

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role account_role NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((role = 'administrator' AND company_id IS NULL) OR
         (role <> 'administrator' AND company_id IS NOT NULL))
);

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_expiry_idx ON auth_sessions (expires_at);

CREATE TABLE service_areas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  state_code CHAR(2) NOT NULL,
  county_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, state_code, county_name)
);
CREATE INDEX service_areas_state_county_idx ON service_areas (state_code, county_name);

CREATE TABLE storage_facilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state_code CHAR(2) NOT NULL,
  postal_code TEXT NOT NULL,
  public_phone TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tow_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tracking_number TEXT NOT NULL UNIQUE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  facility_id UUID NOT NULL REFERENCES storage_facilities(id) ON DELETE RESTRICT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  license_plate TEXT NOT NULL,
  registration_state CHAR(2) NOT NULL,
  vin TEXT,
  make TEXT NOT NULL,
  model TEXT NOT NULL,
  vehicle_color TEXT,
  vehicle_year SMALLINT CHECK (vehicle_year BETWEEN 1886 AND 2200),
  county_name TEXT NOT NULL,
  tow_date DATE NOT NULL,
  reason TEXT NOT NULL,
  release_status release_status NOT NULL DEFAULT 'awaiting_payment',
  storage_rate_cents INTEGER NOT NULL DEFAULT 0 CHECK (storage_rate_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ
);
CREATE INDEX tow_events_company_created_idx ON tow_events (company_id, created_at DESC);
CREATE INDEX tow_events_search_plate_idx
  ON tow_events (upper(license_plate), registration_state) WHERE release_status <> 'released';
CREATE INDEX tow_events_search_vin_idx
  ON tow_events (upper(vin)) WHERE vin IS NOT NULL AND release_status <> 'released';

CREATE TABLE tow_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tow_event_id UUID NOT NULL REFERENCES tow_events(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  image_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (octet_length(image_data) <= 5242880)
);
CREATE INDEX tow_photos_company_tow_idx ON tow_photos (company_id, tow_event_id);

CREATE TABLE missing_vehicle_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  license_plate TEXT,
  registration_state CHAR(2),
  vin TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days'),
  matched_at TIMESTAMPTZ,
  CHECK (license_plate IS NOT NULL OR vin IS NOT NULL),
  CHECK (license_plate IS NULL OR registration_state IS NOT NULL)
);
CREATE INDEX missing_alert_match_plate_idx
  ON missing_vehicle_alerts (upper(license_plate), registration_state)
  WHERE matched_at IS NULL;
CREATE INDEX missing_alert_match_vin_idx
  ON missing_vehicle_alerts (upper(vin)) WHERE matched_at IS NULL;
CREATE INDEX missing_alert_expiry_idx ON missing_vehicle_alerts (expires_at);

CREATE TABLE alert_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id UUID NOT NULL REFERENCES missing_vehicle_alerts(id) ON DELETE CASCADE,
  tow_event_id UUID NOT NULL REFERENCES tow_events(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  UNIQUE (alert_id, tow_event_id)
);
CREATE INDEX alert_notifications_queue_idx ON alert_notifications (status, next_attempt_at, created_at);

CREATE TABLE audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_company_created_idx ON audit_log (company_id, created_at DESC);
