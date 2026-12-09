import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEnvironment } from '../scripts/preflight.js';

test('staging preflight blocks missing core secrets but allows optional integrations', () => {
  const result = validateEnvironment({
    DATABASE_URL: '',
    SESSION_SECRET: 'too-short',
    APP_BASE_URL: 'http://localhost:3000',
    TEST_DATA_ALLOWED: 'false',
  }, 'staging');
  assert.ok(result.errors.includes('DATABASE_URL is required.'));
  assert.ok(result.errors.some((error) => error.includes('SESSION_SECRET')));
  assert.ok(result.warnings.some((warning) => warning.includes('SMTP')));
  assert.ok(result.warnings.some((warning) => warning.includes('Stripe')));
});

test('production preflight requires HTTPS and complete external integrations', () => {
  const result = validateEnvironment({
    DATABASE_URL: 'postgres://user:pass@db.example:5432/wtftowed',
    SESSION_SECRET: 'x'.repeat(32),
    APP_BASE_URL: 'http://staging.example',
    SMTP_HOST: 'smtp.example',
    SMTP_PORT: '587',
    SMTP_FROM: 'noreply@example.com',
    STRIPE_SECRET_KEY: 'sk_live_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PROFESSIONAL_PRICE_ID: 'price_professional',
    STRIPE_ENTERPRISE_PRICE_ID: 'price_enterprise',
    TEST_DATA_ALLOWED: 'false',
  }, 'production');
  assert.ok(result.errors.includes('APP_BASE_URL must use HTTPS in production.'));
});

test('production preflight accepts complete HTTPS configuration', () => {
  const result = validateEnvironment({
    DATABASE_URL: 'postgres://user:pass@db.example:5432/wtftowed',
    SESSION_SECRET: 'x'.repeat(32),
    APP_BASE_URL: 'https://wtftowed.example',
    SMTP_HOST: 'smtp.example',
    SMTP_PORT: '587',
    SMTP_FROM: 'noreply@example.com',
    STRIPE_SECRET_KEY: 'sk_live_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PROFESSIONAL_PRICE_ID: 'price_professional',
    STRIPE_ENTERPRISE_PRICE_ID: 'price_enterprise',
    TEST_DATA_ALLOWED: 'false',
  }, 'production');
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 0);
});
