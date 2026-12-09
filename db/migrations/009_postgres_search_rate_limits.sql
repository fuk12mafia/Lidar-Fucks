CREATE TABLE search_rate_limits (
  rate_key TEXT PRIMARY KEY,
  total_hits INTEGER NOT NULL CHECK (total_hits >= 0),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX search_rate_limits_expiry_idx ON search_rate_limits (expires_at);
