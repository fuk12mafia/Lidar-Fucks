import 'dotenv/config';
import pg from 'pg';
import { readdir as readDirectory } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { Pool } = pg;

export function validateEnvironment(env, mode = 'staging') {
  const errors = [];
  const warnings = [];
  if (!env.DATABASE_URL) errors.push('DATABASE_URL is required.');
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    errors.push('SESSION_SECRET must contain at least 32 characters.');
  }
  let appUrl = null;
  if (!env.APP_BASE_URL) {
    errors.push('APP_BASE_URL is required.');
  } else {
    try {
      appUrl = new URL(env.APP_BASE_URL);
      if (!['http:', 'https:'].includes(appUrl.protocol)) {
        errors.push('APP_BASE_URL must use HTTP or HTTPS.');
      } else if (mode === 'production' && appUrl.protocol !== 'https:') {
        errors.push('APP_BASE_URL must use HTTPS in production.');
      }
    } catch {
      errors.push('APP_BASE_URL is not a valid URL.');
    }
  }

  const smtpFields = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM'];
  const missingSmtp = smtpFields.filter((name) => !env[name]);
  if (missingSmtp.length) {
    const message = `SMTP is incomplete or disabled (missing ${missingSmtp.join(', ')}).`;
    mode === 'production' ? errors.push(message) : warnings.push(message);
  }

  const stripeFields = [
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_PROFESSIONAL_PRICE_ID',
    'STRIPE_ENTERPRISE_PRICE_ID',
  ];
  const missingStripe = stripeFields.filter((name) => !env[name]);
  if (missingStripe.length) {
    const message = `Stripe is incomplete or disabled (missing ${missingStripe.join(', ')}).`;
    mode === 'production' ? errors.push(message) : warnings.push(message);
  }
  if (env.TEST_DATA_ALLOWED !== 'false') {
    warnings.push('TEST_DATA_ALLOWED should be false outside a controlled test environment.');
  }
  return { errors, warnings, appUrl };
}

export async function runPreflight({ env = process.env, mode = 'staging', readdir = null } = {}) {
  const validation = validateEnvironment(env, mode);
  if (!env.DATABASE_URL) return { ok: false, mode, ...validation };

  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    ssl: env.PGSSL === 'true' ? { rejectUnauthorized: true } : undefined,
  });
  let migrations = [];
  let adminCount = null;
  try {
    await pool.query('SELECT 1');
    const migrationRows = await pool.query(
      'SELECT filename FROM schema_migrations ORDER BY filename',
    );
    migrations = migrationRows.rows.map((row) => row.filename);
    const adminRows = await pool.query(
      `SELECT COUNT(*)::int AS count FROM users WHERE role = 'administrator' AND active = true`,
    );
    adminCount = adminRows.rows[0]?.count ?? 0;
  } finally {
    await pool.end();
  }

  const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
  const availableMigrations = (await (readdir ?? readDirectory)(migrationDirectory))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const missingMigrations = availableMigrations.filter((name) => !migrations.includes(name));
  if (missingMigrations.length) {
    validation.errors.push(`Missing applied migrations: ${missingMigrations.join(', ')}.`);
  }
  if (mode === 'production' && adminCount === 0) {
    validation.errors.push('At least one active administrator account is required in production.');
  }
  return {
    ok: validation.errors.length === 0,
    mode,
    errors: validation.errors,
    warnings: validation.warnings,
    appliedMigrations: migrations,
    missingMigrations,
    activeAdministrators: adminCount,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv.includes('--production') ? 'production' : 'staging';
  runPreflight({ mode }).then((result) => {
    const label = mode === 'production' ? 'Production' : 'Staging';
    console.log(`${label} preflight: ${result.ok ? 'ready' : 'blocked'}`);
    for (const warning of result.warnings) console.warn(`WARNING: ${warning}`);
    for (const error of result.errors) console.error(`ERROR: ${error}`);
    if (result.appliedMigrations) {
      console.log(`Applied migrations: ${result.appliedMigrations.length}`);
      console.log(`Active administrators: ${result.activeAdministrators ?? 'unknown'}`);
    }
    process.exitCode = result.ok ? 0 : 1;
  }).catch((error) => {
    console.error(`Preflight could not connect to dependencies: ${error.message}`);
    process.exitCode = 1;
  });
}
