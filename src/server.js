import 'dotenv/config';
import pg from 'pg';
import nodemailer from 'nodemailer';
import Stripe from 'stripe';
import { createApp } from './app.js';

const { Pool } = pg;
const port = Number(process.env.PORT ?? 3000);
const sessionSecret = process.env.SESSION_SECRET;
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
if (!sessionSecret || sessionSecret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_SIZE ?? 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: true } : undefined,
});
pool.on('error', (error) => console.error('Unexpected PostgreSQL pool error:', error));

let smtp = null;
if (process.env.SMTP_HOST && process.env.SMTP_FROM) {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: Number(process.env.SMTP_PORT ?? 587) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
  });
  smtp = { send: ({ to, subject, text }) => transporter.sendMail({ from: process.env.SMTP_FROM, to, subject, text }) };
}

const stripePriceIds = {
  professional: process.env.STRIPE_PROFESSIONAL_PRICE_ID ?? null,
  enterprise: process.env.STRIPE_ENTERPRISE_PRICE_ID ?? null,
};
const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? null;
const publicUrl = process.env.APP_BASE_URL;
let appBaseUrl = null;
if (publicUrl) {
  try {
    const parsedUrl = new URL(publicUrl);
    if (['http:', 'https:'].includes(parsedUrl.protocol)
      && (process.env.NODE_ENV !== 'production' || parsedUrl.protocol === 'https:')) {
      appBaseUrl = parsedUrl.origin;
    }
  } catch {
    console.warn('APP_BASE_URL is invalid; company subscription checkout is disabled.');
  }
}
const stripe = process.env.STRIPE_SECRET_KEY && stripeWebhookSecret && appBaseUrl
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 2 })
  : null;
if (process.env.STRIPE_SECRET_KEY && !stripe) {
  console.warn('Stripe billing is disabled: set the webhook secret and a valid APP_BASE_URL before enabling checkout.');
}

const app = createApp({
  pool,
  sessionSecret,
  smtp,
  stripe,
  stripeWebhookSecret,
  stripePriceIds,
  appBaseUrl,
  isProduction: process.env.NODE_ENV === 'production',
});
const server = app.listen(port, () => console.log(`WTF Towed listening on port ${port}`));

let processingAlerts = false;
async function deliverPendingAlerts() {
  if (!smtp || processingAlerts) return;
  processingAlerts = true;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(
      `UPDATE alert_notifications SET status = 'failed', claimed_at = NULL, next_attempt_at = now()
       WHERE status = 'sending' AND claimed_at < now() - INTERVAL '5 minutes'`,
    );
    const { rows } = await client.query(
      `SELECT n.id, n.email, t.tracking_number
       FROM alert_notifications n
       JOIN tow_events t ON t.id = n.tow_event_id
       WHERE n.status IN ('pending', 'failed') AND n.attempt_count < 8
         AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= now())
       ORDER BY n.created_at LIMIT 25 FOR UPDATE OF n SKIP LOCKED`,
    );
    if (rows.length) {
      await client.query(
        `UPDATE alert_notifications SET status = 'sending', attempt_count = attempt_count + 1,
          claimed_at = now(), next_attempt_at = NULL, failure_reason = NULL
         WHERE id = ANY($1::uuid[])`,
        [rows.map((row) => row.id)],
      );
    }
    await client.query('COMMIT');
    for (const notification of rows) {
      try {
        await smtp.send({
          to: notification.email,
          subject: 'A vehicle matching your WTF Towed alert was located',
          text: `A participating towing company has added a matching vehicle record.\nTracking number: ${notification.tracking_number}\nContact the towing company to confirm recovery details.`,
        });
        await pool.query(
          `UPDATE alert_notifications SET sent_at = now(), status = 'sent', claimed_at = NULL WHERE id = $1`,
          [notification.id],
        );
      } catch (error) {
        console.error('Unable to deliver missing vehicle alert:', error);
        await pool.query(
          `UPDATE alert_notifications SET status = 'failed', claimed_at = NULL, next_attempt_at =
            CASE WHEN attempt_count < 8 THEN now() + (INTERVAL '15 seconds' * power(2, least(attempt_count, 6))) ELSE NULL END,
            failure_reason = $2 WHERE id = $1`,
          [notification.id, String(error.message).slice(0, 500)],
        );
      }
    }
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    console.error('Unable to process missing vehicle alert queue:', error);
  } finally {
    client?.release();
    processingAlerts = false;
  }
}
if (smtp) {
  deliverPendingAlerts();
  const alertWorker = setInterval(deliverPendingAlerts, 15000);
  alertWorker.unref();
}

async function pruneExpiredData() {
  try {
    await pool.query('DELETE FROM auth_sessions WHERE expires_at <= now()');
    await pool.query('DELETE FROM missing_vehicle_alerts WHERE expires_at <= now()');
    await pool.query('DELETE FROM search_rate_limits WHERE expires_at <= now()');
  } catch (error) {
    console.error('Unable to prune expired sessions and vehicle alerts:', error);
  }
}
pruneExpiredData();
const retentionWorker = setInterval(pruneExpiredData, 24 * 60 * 60 * 1000);
retentionWorker.unref();

async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
