CREATE TYPE membership_tier AS ENUM ('free', 'professional', 'enterprise');

ALTER TABLE companies
  ADD COLUMN membership_tier membership_tier NOT NULL DEFAULT 'free',
  ADD COLUMN membership_status TEXT NOT NULL DEFAULT 'free'
    CHECK (membership_status IN ('free', 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')),
  ADD COLUMN stripe_customer_id TEXT UNIQUE,
  ADD COLUMN stripe_subscription_id TEXT UNIQUE,
  ADD COLUMN stripe_subscription_created_at TIMESTAMPTZ,
  ADD COLUMN subscription_period_end TIMESTAMPTZ;

CREATE TABLE stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
