import { z } from 'zod';

const companyIdSchema = z.string().uuid();
const plans = ['professional', 'enterprise'];
const subscriptionStatuses = new Set([
  'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due',
  'canceled', 'unpaid', 'paused',
]);

function referenceId(reference) {
  if (typeof reference === 'string') return reference;
  return reference && typeof reference.id === 'string' ? reference.id : null;
}

export async function processStripeWebhook({ pool, event, stripePriceIds }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertedEvent = await client.query(
      `INSERT INTO stripe_webhook_events (event_id, event_type)
       VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [event.id, event.type],
    );
    if (!insertedEvent.rowCount) {
      await client.query('COMMIT');
      return { duplicate: true };
    }

    const object = event.data.object;
    if (event.type === 'checkout.session.completed' && object.mode === 'subscription') {
      const companyId = companyIdSchema.safeParse(object.metadata?.company_id);
      const planKey = object.metadata?.plan_key;
      if (companyId.success && plans.includes(planKey) && stripePriceIds[planKey]) {
        const updated = await client.query(
          `UPDATE companies SET
             stripe_customer_id = COALESCE(stripe_customer_id, $2),
             stripe_subscription_id = CASE WHEN $3 IS NULL THEN stripe_subscription_id ELSE $3 END,
             stripe_subscription_created_at = CASE WHEN $3 IS NULL THEN stripe_subscription_created_at ELSE NULL END
           WHERE id = $1 AND (stripe_customer_id IS NULL OR stripe_customer_id = $2)
           RETURNING id`,
          [companyId.data, referenceId(object.customer), referenceId(object.subscription)],
        );
        if (!updated.rowCount) throw new Error('Stripe checkout does not match an existing company.');
        await client.query(
          `INSERT INTO audit_log (company_id, action, entity_type, entity_id, details)
           VALUES ($1, 'billing.checkout_completed', 'company', $1::text, $2)`,
          [companyId.data, JSON.stringify({ plan: planKey })],
        );
      }
    }

    if (event.type.startsWith('customer.subscription.')) {
      const subscription = object;
      const customerId = referenceId(subscription.customer);
      const subscriptionId = referenceId(subscription);
      const companyId = companyIdSchema.safeParse(subscription.metadata?.company_id);
      const priceId = subscription.items?.data?.[0]?.price?.id;
      const planKey = Object.entries(stripePriceIds)
        .find(([, configuredPriceId]) => configuredPriceId && configuredPriceId === priceId)?.[0];
      if (companyId.success && planKey && plans.includes(planKey) && subscriptionStatuses.has(subscription.status)) {
        const current = await client.query(
          `SELECT stripe_subscription_id, stripe_customer_id, stripe_subscription_created_at
           FROM companies WHERE id = $1 FOR UPDATE`,
          [companyId.data],
        );
        if (!current.rowCount) throw new Error('Stripe subscription does not match an existing company.');
        if (current.rows[0].stripe_customer_id
          && current.rows[0].stripe_customer_id !== customerId) {
          throw new Error('Stripe subscription customer does not match its company.');
        }
        const currentSubscriptionId = current.rows[0].stripe_subscription_id;
        if (currentSubscriptionId && currentSubscriptionId !== subscriptionId) {
          const currentCreatedAt = current.rows[0].stripe_subscription_created_at
            ? new Date(current.rows[0].stripe_subscription_created_at).getTime() / 1000
            : null;
          if (event.type !== 'customer.subscription.created'
            || currentCreatedAt === null
            || !Number.isFinite(subscription.created)
            || subscription.created <= currentCreatedAt) {
            await client.query('COMMIT');
            return { duplicate: false, stale: true };
          }
        }
        const company = await client.query(
          `UPDATE companies SET membership_tier = $2::membership_tier,
             membership_status = $3,
             stripe_customer_id = COALESCE(stripe_customer_id, $4),
             stripe_subscription_id = $5,
             stripe_subscription_created_at = CASE WHEN $6::bigint IS NULL
               THEN stripe_subscription_created_at ELSE to_timestamp($6::bigint) END,
             subscription_period_end = CASE WHEN $7::bigint IS NULL THEN NULL
               ELSE to_timestamp($7::bigint) END
           WHERE id = $1 AND (stripe_customer_id IS NULL OR stripe_customer_id = $4)
           RETURNING id`,
          [
            companyId.data,
            planKey,
            subscription.status,
            customerId,
            subscriptionId,
            subscription.created ?? null,
            subscription.current_period_end ?? null,
          ],
        );
        if (!company.rowCount) throw new Error('Stripe subscription does not match an existing company.');
        await client.query(
          `INSERT INTO audit_log (company_id, action, entity_type, entity_id, details)
           VALUES ($1, 'billing.subscription_updated', 'company', $1::text, $2)`,
          [companyId.data, JSON.stringify({ plan: planKey, status: subscription.status })],
        );
      }
    }

    await client.query('COMMIT');
    return { duplicate: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
