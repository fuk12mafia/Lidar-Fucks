import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { processStripeWebhook } from '../src/billing.js';

function createPool({ duplicate = false, currentSubscription = null } = {}) {
  const statements = [];
  let released = false;
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (sql.includes('INSERT INTO stripe_webhook_events')) {
        return { rowCount: duplicate ? 0 : 1, rows: duplicate ? [] : [{ event_id: values[0] }] };
      }
      if (sql.includes('SELECT stripe_subscription_id, stripe_customer_id')) {
        return { rowCount: 1, rows: [{
          stripe_subscription_id: currentSubscription?.id ?? null,
          stripe_customer_id: currentSubscription?.customer ?? null,
          stripe_subscription_created_at: currentSubscription?.createdAt ?? null,
        }] };
      }
      if (sql.includes('UPDATE companies SET membership_tier')) return { rowCount: 1, rows: [{ id: values[0] }] };
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; },
  };
  return {
    statements,
    isReleased: () => released,
    async connect() { return client; },
  };
}

const subscriptionEvent = {
  id: 'evt_subscription_123',
  type: 'customer.subscription.updated',
  data: {
    object: {
      id: 'sub_123',
      customer: 'cus_123',
      created: 1790000000,
      status: 'active',
      current_period_end: 1800000000,
      metadata: { company_id: 'c1100000-0000-4000-8000-000000000001' },
      items: { data: [{ price: { id: 'price_pro' } }] },
    },
  },
};

test('applies signed subscription events using only configured Stripe prices', async () => {
  const pool = createPool();
  const result = await processStripeWebhook({
    pool,
    event: subscriptionEvent,
    stripePriceIds: { professional: 'price_pro', enterprise: 'price_enterprise' },
  });
  assert.deepEqual(result, { duplicate: false });
  assert.equal(pool.isReleased(), true);
  const update = pool.statements.find(({ sql }) => sql.includes('UPDATE companies SET membership_tier'));
  assert.ok(update);
  assert.equal(update.values[1], 'professional');
  assert.equal(update.values[2], 'active');
  assert.ok(pool.statements.some(({ sql }) => sql.includes('COMMIT')));
});

test('records duplicate webhook events without applying their effects twice', async () => {
  const pool = createPool({ duplicate: true });
  const result = await processStripeWebhook({
    pool,
    event: subscriptionEvent,
    stripePriceIds: { professional: 'price_pro' },
  });
  assert.deepEqual(result, { duplicate: true });
  assert.equal(pool.statements.some(({ sql }) => sql.includes('UPDATE companies')), false);
  assert.ok(pool.statements.some(({ sql }) => sql.includes('COMMIT')));
});

test('ignores stale cancellation events for an older company subscription', async () => {
  const pool = createPool({
    currentSubscription: {
      id: 'sub_current',
      customer: 'cus_123',
      createdAt: new Date(1800000000 * 1000),
    },
  });
  const oldSubscriptionEvent = {
    ...subscriptionEvent,
    id: 'evt_old_subscription',
    type: 'customer.subscription.deleted',
    data: {
      object: {
        ...subscriptionEvent.data.object,
        id: 'sub_old',
        status: 'canceled',
        created: 1700000000,
      },
    },
  };
  const result = await processStripeWebhook({
    pool,
    event: oldSubscriptionEvent,
    stripePriceIds: { professional: 'price_pro' },
  });
  assert.deepEqual(result, { duplicate: false, stale: true });
  assert.equal(pool.statements.some(({ sql }) => sql.includes('UPDATE companies')), false);
});

test('checkout completion does not activate a paid plan before subscription confirmation', async () => {
  const pool = createPool();
  const event = {
    id: 'evt_checkout_123',
    type: 'checkout.session.completed',
    data: {
      object: {
        mode: 'subscription',
        customer: 'cus_123',
        subscription: 'sub_123',
        metadata: {
          company_id: 'c1100000-0000-4000-8000-000000000001',
          plan_key: 'professional',
        },
      },
    },
  };
  await processStripeWebhook({
    pool,
    event,
    stripePriceIds: { professional: 'price_pro' },
  });
  const update = pool.statements.find(({ sql }) => sql.includes('UPDATE companies SET'));
  assert.ok(update);
  assert.doesNotMatch(update.sql, /membership_tier\s*=/);
});

test('verifies Stripe webhook signatures against the original request body', async () => {
  const secret = 'whsec_billing_test';
  const stripe = new Stripe('sk_test_billing_signature');
  const pool = createPool();
  const server = createServer(createApp({
    pool,
    sessionSecret: 'h'.repeat(32),
    stripe,
    stripeWebhookSecret: secret,
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const payload = JSON.stringify({ id: 'evt_signed_test', type: 'customer.created', data: { object: {} } });
  const rawBody = Buffer.from(payload);
  const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret });
  try {
    const accepted = await fetch(`http://127.0.0.1:${server.address().port}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: rawBody,
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { received: true, duplicate: false });

    const rejected = await fetch(`http://127.0.0.1:${server.address().port}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 'invalid' },
      body: rawBody,
    });
    assert.equal(rejected.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
