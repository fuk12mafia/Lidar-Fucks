import express from 'express';
import helmet from 'helmet';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { processStripeWebhook } from './billing.js';
import { PostgresRateLimitStore } from './postgres-rate-limit-store.js';
import {
  calculateStorageCharge,
  buildVehicleSearchQuery,
  createSessionToken,
  hashPassword,
  hashSessionToken,
  makeTrackingNumber,
  makeClaimReference,
  createPasswordResetToken,
  normalizePlate,
  normalizeVin,
  US_STATE_CODES,
  verifyPassword,
} from './domain.js';

const emailSchema = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
const stateSchema = z.string().trim().length(2).transform((value) => value.toUpperCase())
  .refine((value) => US_STATE_CODES.includes(value), { message: 'Select a valid U.S. state.' });
const passwordSchema = z.string().min(12).max(128);
const roleForCompany = ['company_owner', 'dispatcher', 'driver', 'property_manager', 'law_enforcement'];

function validate(schema, input) {
  const result = schema.safeParse(input);
  return result.success ? { data: result.data } : { error: result.error.issues[0]?.message ?? 'Invalid request.' };
}

function sendValidationError(res, message) {
  return res.status(400).json({ error: message });
}

function createLoginRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again later.' },
  });
}

export function createApp({
  pool,
  sessionSecret,
  smtp = null,
  stripe = null,
  stripeWebhookSecret = null,
  stripePriceIds = {},
  appBaseUrl = null,
  isProduction = false,
}) {
  if (!sessionSecret || sessionSecret.length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters.');
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'] } } }));
  app.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('origin')) {
      try {
        if (new URL(req.get('origin')).host !== req.get('host')) {
          return res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid request origin.' });
      }
    }
    next();
  });
  app.post('/api/billing/webhook', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    if (!stripe || !stripeWebhookSecret) return res.status(503).json({ error: 'Billing webhook is not configured.' });
    const signature = req.get('stripe-signature');
    let event;
    try {
      if (!signature) return res.status(400).json({ error: 'Stripe signature is required.' });
      event = stripe.webhooks.constructEvent(req.body, signature, stripeWebhookSecret);
    } catch (error) {
      console.warn('Rejected Stripe webhook signature:', error.message);
      return res.status(400).json({ error: 'Invalid Stripe webhook signature.' });
    }
    try {
      const result = await processStripeWebhook({ pool, event, stripePriceIds });
      res.json({ received: true, duplicate: result.duplicate });
    } catch (error) {
      console.error('Unable to process Stripe webhook:', error);
      res.status(500).json({ error: 'Stripe event processing failed. The event may be retried.' });
    }
  });
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static('public', { index: 'index.html', maxAge: isProduction ? '1h' : 0 }));

  const publicSearchLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    store: new PostgresRateLimitStore(pool, 'public-search'),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Search limit reached. Try again later.' },
  });
  const loginLimiter = createLoginRateLimiter();
  const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 5 },
  }).array('photos', 5);
  const photoRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Photo upload limit reached. Try again later.' },
  });
  const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Registration limit reached. Try again later.' },
  });
  const alertLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Alert limit reached. Try again later.' },
  });
  const billingLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Billing request limit reached. Try again later.' },
  });
  const resetLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Password reset request limit reached. Try again later.' },
  });
  const claimLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 8,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Claim limit reached. Try again later.' },
  });

  const billingConfigured = Boolean(stripe && stripeWebhookSecret && appBaseUrl);
  const checkoutPlans = ['professional', 'enterprise'].filter((plan) => Boolean(stripePriceIds[plan]));

  async function requireUser(req, res, next) {
    const token = req.cookies?.wtf_session ?? req.headers.cookie?.match(/(?:^|;\s*)wtf_session=([^;]+)/)?.[1];
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return res.status(401).json({ error: 'Sign in to continue.' });
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.company_id, u.email, u.full_name, u.role, u.active,
                u.partner_access_approved,
                c.status AS company_status, c.legal_name AS company_name
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active = true`,
        [hashSessionToken(token, sessionSecret)],
      );
      if (!rows[0]) return res.status(401).json({ error: 'Session expired. Sign in again.' });
      if (rows[0].company_status === 'suspended') {
        await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashSessionToken(token, sessionSecret)]);
        return res.status(403).json({ error: 'Your company account is suspended.' });
      }
      if (['property_manager', 'law_enforcement'].includes(rows[0].role)
        && !rows[0].partner_access_approved) {
        return res.status(403).json({ error: 'Partner access is awaiting administrator review.' });
      }
      req.user = rows[0];
      next();
    } catch (error) {
      next(error);
    }
  }

  function allowRoles(...roles) {
    return (req, res, next) => {
      if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'You do not have permission to perform this action.' });
      next();
    };
  }

  function requireApprovedCompany(req, res, next) {
    if (req.user.company_status !== 'approved') return res.status(403).json({ error: 'Your company must be approved before using this feature.' });
    next();
  }

  async function audit(actor, action, entityType, entityId, details = {}) {
    await pool.query(
      `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [actor?.id ?? null, actor?.company_id ?? null, action, entityType, entityId ?? null, JSON.stringify(details)],
    );
  }

  app.get('/api/health', async (_req, res, next) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'connected' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/register-company', registerLimiter, async (req, res, next) => {
    const schema = z.object({
      legalName: z.string().trim().min(2).max(180),
      phone: z.string().trim().min(7).max(30),
      contactEmail: emailSchema,
      fullName: z.string().trim().min(2).max(120),
      email: emailSchema,
      password: passwordSchema,
      state: stateSchema,
      counties: z.array(z.string().trim().min(2).max(100)).min(1).max(30),
    });
    const parsed = validate(schema, req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const input = parsed.data;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const companyResult = await client.query(
        `INSERT INTO companies (legal_name, phone, contact_email)
         VALUES ($1, $2, $3) RETURNING id`,
        [input.legalName, input.phone, input.contactEmail],
      );
      const companyId = companyResult.rows[0].id;
      const passwordHash = await hashPassword(input.password);
      const ownerResult = await client.query(
        `INSERT INTO users (company_id, email, password_hash, full_name, role)
         VALUES ($1, $2, $3, $4, 'company_owner') RETURNING id`,
        [companyId, input.email, passwordHash, input.fullName],
      );
      for (const county of [...new Set(input.counties.map((name) => name.trim()))]) {
        await client.query(
          'INSERT INTO service_areas (company_id, state_code, county_name) VALUES ($1, $2, $3)',
          [companyId, input.state, county],
        );
      }
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id)
         VALUES ($1, $2, 'company.registered', 'company', ($2::uuid)::text)`,
        [ownerResult.rows[0].id, companyId],
      );
      await client.query('COMMIT');
      res.status(201).json({ message: 'Registration received. Your company will appear after administrator approval.' });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') return res.status(409).json({ error: 'An account already uses that email address.' });
      next(error);
    } finally {
      client.release();
    }
  });

  app.post('/api/auth/login', loginLimiter, async (req, res, next) => {
    const parsed = validate(z.object({ email: emailSchema, password: z.string().min(1).max(128) }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.password_hash, u.role, u.partner_access_approved,
                c.status AS company_status
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.email = $1 AND u.active = true`,
        [parsed.data.email],
      );
      const found = rows[0];
      const passwordHash = found?.password_hash ?? 'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);
      const passwordMatches = await verifyPassword(parsed.data.password, passwordHash);
      if (!found || !passwordMatches) return res.status(401).json({ error: 'Email or password is incorrect.' });
      if (found.company_status === 'suspended') {
        return res.status(403).json({ error: 'Your company account is suspended.' });
      }
      if (['property_manager', 'law_enforcement'].includes(found.role)
        && !found.partner_access_approved) {
        return res.status(403).json({ error: 'Partner access is awaiting administrator review.' });
      }
      const token = createSessionToken();
      await pool.query(
        `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + INTERVAL '12 hours')`,
        [hashSessionToken(token, sessionSecret), found.id],
      );
      res.cookie('wtf_session', token, {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'lax',
        path: '/',
        maxAge: 12 * 60 * 60 * 1000,
      });
      res.json({ message: 'Signed in.' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      const token = req.headers.cookie?.match(/(?:^|;\s*)wtf_session=([^;]+)/)?.[1];
      if (token && /^[a-zA-Z0-9_-]{43}$/.test(token)) {
        await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashSessionToken(token, sessionSecret)]);
      }
      res.clearCookie('wtf_session', { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' });
      res.json({ message: 'Signed out.' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/password-reset/request', resetLimiter, async (req, res, next) => {
    const parsed = validate(z.object({ email: emailSchema }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `SELECT id, email FROM users WHERE email = $1 AND active = true`,
        [parsed.data.email],
      );
      if (rows[0]) {
        const token = createPasswordResetToken();
        await pool.query(
          `UPDATE password_reset_tokens SET used_at = now()
           WHERE user_id = $1 AND used_at IS NULL`,
          [rows[0].id],
        );
        await pool.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + INTERVAL '30 minutes')`,
          [rows[0].id, hashSessionToken(token, sessionSecret)],
        );
        if (smtp && appBaseUrl) {
          const resetUrl = new URL(`/?reset=${encodeURIComponent(token)}`, appBaseUrl).toString();
          await smtp.send({
            to: rows[0].email,
            subject: 'Reset your WTF Towed password',
            text: `Use this secure link within 30 minutes:\n${resetUrl}\n\nIf you did not request this, ignore the message.`,
          }).catch((error) => {
            console.error('Unable to deliver password reset email:', error);
          });
        }
      }
      res.json({ message: 'If that account exists, password reset instructions may be sent.' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/password-reset/confirm', resetLimiter, async (req, res, next) => {
    const parsed = validate(z.object({
      token: z.string().trim().min(43).max(43),
      password: passwordSchema,
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT r.id, r.user_id
         FROM password_reset_tokens r JOIN users u ON u.id = r.user_id
         WHERE r.token_hash = $1 AND r.used_at IS NULL
           AND r.expires_at > now() AND u.active = true
         FOR UPDATE OF r`,
        [hashSessionToken(parsed.data.token, sessionSecret)],
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'This reset link is invalid or has expired.' });
      }
      const passwordHash = await hashPassword(parsed.data.password);
      await client.query(
        `UPDATE users SET password_hash = $1 WHERE id = $2`,
        [passwordHash, rows[0].user_id],
      );
      await client.query(
        `UPDATE password_reset_tokens SET used_at = now()
         WHERE user_id = $1 AND used_at IS NULL`,
        [rows[0].user_id],
      );
      await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [rows[0].user_id]);
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id)
         VALUES ($1, NULL, 'password_reset.completed', 'user', $1::text)`,
        [rows[0].user_id],
      );
      await client.query('COMMIT');
      res.json({ message: 'Password updated. Sign in again on all devices.' });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/auth/me', requireUser, (req, res) => {
    res.json({
      user: {
        id: req.user.id,
        email: req.user.email,
        fullName: req.user.full_name,
        role: req.user.role,
        companyId: req.user.company_id,
        companyName: req.user.company_name,
        companyStatus: req.user.company_status,
      },
    });
  });

  app.post('/api/auth/password/change', requireUser, async (req, res, next) => {
    const parsed = validate(z.object({
      currentPassword: z.string().min(1).max(128),
      newPassword: passwordSchema,
    }).refine((value) => value.currentPassword !== value.newPassword, {
      message: 'New password must be different from the current password.',
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT password_hash FROM users WHERE id = $1 AND active = true FOR UPDATE`,
        [req.user.id],
      );
      if (!rows[0] || !await verifyPassword(parsed.data.currentPassword, rows[0].password_hash)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      const passwordHash = await hashPassword(parsed.data.newPassword);
      await client.query(
        `UPDATE users SET password_hash = $1 WHERE id = $2`,
        [passwordHash, req.user.id],
      );
      const token = req.headers.cookie?.match(/(?:^|;\s*)wtf_session=([^;]+)/)?.[1];
      const activeTokenHash = token && /^[a-zA-Z0-9_-]{43}$/.test(token)
        ? hashSessionToken(token, sessionSecret)
        : null;
      if (activeTokenHash) {
        await client.query(
          `DELETE FROM auth_sessions WHERE user_id = $1 AND token_hash <> $2`,
          [req.user.id, activeTokenHash],
        );
      } else {
        await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [req.user.id]);
      }
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id)
         VALUES ($1, $2, 'password.changed', 'user', $1::text)`,
        [req.user.id, req.user.company_id],
      );
      await client.query('COMMIT');
      res.json({ message: 'Password updated. Other active sessions were revoked.' });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/billing/status', requireUser, allowRoles(...roleForCompany), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT membership_tier, membership_status, subscription_period_end,
                (stripe_customer_id IS NOT NULL) AS has_billing_customer
         FROM companies WHERE id = $1`,
        [req.user.company_id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Company not found.' });
      res.json({
        membership: {
          ...rows[0],
          checkoutEnabled: billingConfigured,
          availablePlans: billingConfigured ? checkoutPlans : [],
          canManage: Boolean(billingConfigured && rows[0].has_billing_customer),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/billing/checkout', billingLimiter, requireUser, allowRoles('company_owner'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({ plan: z.enum(['professional', 'enterprise']) }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    if (!billingConfigured) return res.status(503).json({ error: 'Company subscriptions are not configured in this environment.' });
    const priceId = stripePriceIds[parsed.data.plan];
    if (!priceId) return res.status(503).json({ error: 'This membership plan is not configured yet.' });
    try {
      const { rows } = await pool.query(
        `SELECT id, legal_name, contact_email, stripe_customer_id, stripe_subscription_id,
                membership_status
         FROM companies WHERE id = $1 AND status = 'approved'`,
        [req.user.company_id],
      );
      const company = rows[0];
      if (!company) return res.status(404).json({ error: 'Approved company account not found.' });
      if (company.stripe_subscription_id
        && ['active', 'trialing', 'past_due', 'incomplete'].includes(company.membership_status)) {
        return res.status(409).json({ error: 'A subscription already exists. Use the billing portal to manage or change it.' });
      }

      let customerId = company.stripe_customer_id;
      if (!customerId) {
        const customer = await stripe.customers.create(
          {
            name: company.legal_name,
            email: company.contact_email,
            metadata: { company_id: company.id },
          },
          { idempotencyKey: `wtf-towed-company-${company.id}` },
        );
        customerId = customer.id;
        const persistedCustomer = await pool.query(
          `UPDATE companies SET stripe_customer_id = COALESCE(stripe_customer_id, $2)
           WHERE id = $1 RETURNING stripe_customer_id`,
          [company.id, customerId],
        );
        customerId = persistedCustomer.rows[0].stripe_customer_id;
      }

      const metadata = { company_id: company.id, plan_key: parsed.data.plan };
      const checkout = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: customerId,
        client_reference_id: company.id,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata,
        subscription_data: { metadata },
        success_url: new URL('/?billing=success', appBaseUrl).toString(),
        cancel_url: new URL('/?billing=cancelled', appBaseUrl).toString(),
      });
      if (!checkout.url) return res.status(502).json({ error: 'Stripe did not return a checkout link.' });
      await audit(req.user, 'billing.checkout_started', 'company', company.id, { plan: parsed.data.plan });
      res.json({ url: checkout.url });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/billing/portal', billingLimiter, requireUser, allowRoles('company_owner'), requireApprovedCompany, async (req, res, next) => {
    if (!billingConfigured) return res.status(503).json({ error: 'Company billing is not configured in this environment.' });
    try {
      const { rows } = await pool.query(
        `SELECT stripe_customer_id FROM companies WHERE id = $1 AND status = 'approved'`,
        [req.user.company_id],
      );
      if (!rows[0]?.stripe_customer_id) return res.status(409).json({ error: 'Start a Stripe subscription before opening the billing portal.' });
      const portal = await stripe.billingPortal.sessions.create({
        customer: rows[0].stripe_customer_id,
        return_url: new URL('/?billing=returned', appBaseUrl).toString(),
      });
      res.json({ url: portal.url });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/search', publicSearchLimiter, async (req, res, next) => {
    const schema = z.object({
      licensePlate: z.string().trim().min(1).max(20).optional(),
      registrationState: stateSchema.optional(),
      vin: z.string().trim().min(5).max(30).optional(),
      make: z.string().trim().min(1).max(80).optional(),
      model: z.string().trim().min(1).max(80).optional(),
      color: z.string().trim().min(1).max(60).optional(),
      county: z.string().trim().min(2).max(100).optional(),
      towDate: z.string().date().optional(),
    }).refine((value) => Object.values(value).some(Boolean), { message: 'Enter at least one vehicle detail.' })
      .refine((value) => !value.licensePlate || value.registrationState, { message: 'Select the registration state when searching by plate.' })
      .refine((value) => value.vin || value.licensePlate || Object.values(value).filter(Boolean).length >= 3,
        { message: 'Search by plate or VIN, or enter at least three other vehicle details.' });
    const parsed = validate(schema, req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const search = buildVehicleSearchQuery(parsed.data);
    try {
      const { rows } = await pool.query(search.sql, search.values);
      res.json({
        results: rows.map((row) => ({
          vehicle: [row.vehicle_color, row.make, row.model].filter(Boolean).join(' '),
          county: row.county_name,
          state: row.registration_state,
          towDate: row.tow_date,
          releaseStatus: row.release_status,
          trackingNumber: row.tracking_number,
          company: { name: row.company_name, phone: row.company_phone },
          pickupArea: `${row.facility_city}, ${row.facility_state}`,
          pickupPhone: row.facility_phone,
        })),
        count: rows.length,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/alerts', alertLimiter, async (req, res, next) => {
    const parsed = validate(z.object({
      email: emailSchema,
      licensePlate: z.string().trim().min(1).max(20).optional(),
      registrationState: stateSchema.optional(),
      vin: z.string().trim().min(5).max(30).optional(),
    }).refine((value) => value.licensePlate || value.vin, { message: 'Enter a plate or VIN to create an alert.' })
      .refine((value) => !value.licensePlate || value.registrationState, { message: 'Select the registration state when entering a plate.' }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      await pool.query(
        `INSERT INTO missing_vehicle_alerts (email, license_plate, registration_state, vin)
         VALUES ($1, $2, $3, $4)`,
        [parsed.data.email, parsed.data.licensePlate ? normalizePlate(parsed.data.licensePlate) : null,
          parsed.data.registrationState ?? null, parsed.data.vin ? normalizeVin(parsed.data.vin) : null],
      );
      res.status(201).json({
        message: smtp
          ? 'Alert saved for 30 days. We will email you if a matching record is added.'
          : 'Alert saved for 30 days. Email delivery is not configured in this environment yet.',
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/recovery-claims', claimLimiter, async (req, res, next) => {
    const parsed = validate(z.object({
      trackingNumber: z.string().trim().regex(/^WTF-[A-F0-9]{12}$/, 'Enter a valid WTF tracking number.'),
      fullName: z.string().trim().min(2).max(120),
      email: emailSchema,
      phone: z.string().trim().min(7).max(30).optional().or(z.literal('')),
      relationship: z.enum(['owner', 'co_owner', 'authorized_agent', 'family_member']),
      ownershipAttestation: z.literal(true),
      evidenceReference: z.string().trim().min(3).max(500).optional().or(z.literal('')),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tow = await client.query(
        `SELECT t.id, t.company_id
         FROM tow_events t JOIN companies c ON c.id = t.company_id
         WHERE t.tracking_number = $1 AND c.status = 'approved'
           AND t.release_status <> 'released'
         FOR SHARE`,
        [parsed.data.trackingNumber],
      );
      if (!tow.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'An active vehicle record was not found for that tracking number.' });
      }
      const result = await client.query(
        `INSERT INTO recovery_claims
         (reference_number, tow_event_id, company_id, claimant_name, claimant_email,
          claimant_phone, relationship, ownership_attestation, evidence_reference)
         VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), $7, true, NULLIF($8, ''))
         RETURNING id, reference_number, status, created_at`,
        [
          makeClaimReference(),
          tow.rows[0].id,
          tow.rows[0].company_id,
          parsed.data.fullName,
          parsed.data.email,
          parsed.data.phone ?? '',
          parsed.data.relationship,
          parsed.data.evidenceReference ?? '',
        ],
      );
      await client.query(
        `INSERT INTO audit_log (company_id, action, entity_type, entity_id, details)
         VALUES ($1, 'recovery_claim.submitted', 'recovery_claim', $2::text, $3)`,
        [
          tow.rows[0].company_id,
          result.rows[0].id,
          JSON.stringify({ trackingNumber: parsed.data.trackingNumber, relationship: parsed.data.relationship }),
        ],
      );
      await client.query('COMMIT');
      res.status(201).json({
        claim: {
          referenceNumber: result.rows[0].reference_number,
          status: result.rows[0].status,
          createdAt: result.rows[0].created_at,
        },
        message: 'Claim submitted. The towing company must verify ownership and supporting evidence before approval.',
      });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.post('/api/recovery-claims/:reference/status', claimLimiter, async (req, res, next) => {
    const reference = z.string().regex(/^CLM-[A-F0-9]{10}$/).safeParse(req.params.reference);
    if (!reference.success) return sendValidationError(res, 'Enter a valid claim reference.');
    const parsed = validate(z.object({ email: emailSchema }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `SELECT c.reference_number, c.status, c.created_at, c.reviewed_at,
                c.ownership_evidence_verified, c.balance_confirmed, c.release_authorized,
                c.release_balance_cents, t.release_status, co.status AS company_status,
                COALESCE(rp.status, 'none') AS payment_status
         FROM recovery_claims c
         JOIN tow_events t ON t.id = c.tow_event_id
         JOIN companies co ON co.id = c.company_id
         LEFT JOIN recovery_payments rp ON rp.claim_id = c.id
         WHERE c.reference_number = $1 AND c.claimant_email = $2`,
        [reference.data, parsed.data.email],
      );
      const claim = rows[0];
      if (!claim) return res.status(404).json({ error: 'Recovery claim not found.' });
      const paymentAvailable = billingConfigured
        && claim.company_status === 'approved'
        && claim.release_status !== 'released'
        && claim.status === 'approved'
        && claim.ownership_evidence_verified
        && claim.balance_confirmed
        && claim.release_authorized
        && claim.release_balance_cents > 0
        && !['pending', 'paid'].includes(claim.payment_status);
      res.json({
        claim: {
          referenceNumber: claim.reference_number,
          status: claim.status,
          createdAt: claim.created_at,
          reviewedAt: claim.reviewed_at,
          paymentStatus: claim.payment_status,
          released: claim.release_status === 'released',
          paymentAvailable,
          paymentConfigured: billingConfigured,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/recovery-claims/:reference/payment', claimLimiter, async (req, res, next) => {
    if (!billingConfigured || !stripe) {
      return res.status(503).json({ error: 'Recovery payments are not configured in this environment.' });
    }
    const reference = z.string().regex(/^CLM-[A-F0-9]{10}$/).safeParse(req.params.reference);
    if (!reference.success) return sendValidationError(res, 'Enter a valid claim reference.');
    const parsed = validate(z.object({ email: emailSchema }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claim = await client.query(
        `SELECT c.id, c.tow_event_id, c.company_id, c.claimant_email,
                c.status, c.ownership_evidence_verified, c.balance_confirmed,
                c.release_authorized, c.release_balance_cents,
                t.tracking_number, t.release_status,
                co.status AS company_status
         FROM recovery_claims c
         JOIN tow_events t ON t.id = c.tow_event_id
         JOIN companies co ON co.id = c.company_id
         WHERE c.reference_number = $1
         FOR UPDATE OF c`,
        [reference.data],
      );
      const found = claim.rows[0];
      if (!found || found.claimant_email !== parsed.data.email) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Recovery claim not found.' });
      }
      if (found.company_status !== 'approved' || found.release_status === 'released') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This vehicle or company is no longer eligible for recovery payment.' });
      }
      if (found.status !== 'approved'
        || !found.ownership_evidence_verified
        || !found.balance_confirmed
        || !found.release_authorized
        || !found.release_balance_cents) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'The claim is not ready for payment.' });
      }
      const existing = await client.query(
        `SELECT status, stripe_session_id FROM recovery_payments WHERE claim_id = $1 FOR UPDATE`,
        [found.id],
      );
      if (existing.rows[0]?.status === 'paid') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'This claim is already paid.' });
      }
      if (existing.rows[0]?.status === 'pending' && existing.rows[0].stripe_session_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'A payment session already exists. Complete it or wait for it to expire.' });
      }
      let payment;
      if (existing.rows[0]) {
        payment = await client.query(
          `UPDATE recovery_payments SET amount_cents = $2, status = 'pending', stripe_session_id = NULL,
             stripe_payment_intent_id = NULL, paid_at = NULL
           WHERE claim_id = $1 RETURNING id`,
          [found.id, found.release_balance_cents],
        );
      } else {
        payment = await client.query(
          `INSERT INTO recovery_payments
             (claim_id, tow_event_id, company_id, amount_cents)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [found.id, found.tow_event_id, found.company_id, found.release_balance_cents],
        );
      }
      const paymentId = payment.rows[0].id;
      const checkout = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: found.claimant_email,
        client_reference_id: found.id,
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: found.release_balance_cents,
            product_data: {
              name: `WTF Towed vehicle recovery - ${found.tracking_number}`,
              description: `Recovery claim ${reference.data}`,
            },
          },
        }],
        metadata: {
          payment_kind: 'recovery_payment',
          payment_id: paymentId,
          claim_id: found.id,
          tow_event_id: found.tow_event_id,
          company_id: found.company_id,
        },
        success_url: new URL(`/?recovery=success&claim=${encodeURIComponent(reference.data)}`, appBaseUrl).toString(),
        cancel_url: new URL(`/?recovery=cancelled&claim=${encodeURIComponent(reference.data)}`, appBaseUrl).toString(),
      }, { idempotencyKey: `wtf-recovery-${paymentId}` });
      if (!checkout.url) throw new Error('Stripe did not return a recovery checkout link.');
      await client.query(
        `UPDATE recovery_payments SET stripe_session_id = $2 WHERE id = $1`,
        [paymentId, checkout.id],
      );
      await client.query(
        `INSERT INTO audit_log (company_id, action, entity_type, entity_id, details)
         VALUES ($1, 'recovery_payment.checkout_started', 'recovery_claim', $2, $3)`,
        [found.company_id, found.id, JSON.stringify({ paymentId, claimReference: reference.data })],
      );
      await client.query('COMMIT');
      res.json({ url: checkout.url });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/coverage', async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.legal_name AS company_name, a.state_code, a.county_name
         FROM service_areas a JOIN companies c ON c.id = a.company_id
         WHERE c.status = 'approved'
         ORDER BY a.state_code, a.county_name, c.legal_name`,
      );
      const facilities = await pool.query(
        `SELECT c.legal_name AS company_name, f.name AS facility_name, f.city, f.state_code
         FROM storage_facilities f JOIN companies c ON c.id = f.company_id
         WHERE c.status = 'approved'
         ORDER BY f.state_code, f.city, f.name`,
      );
      res.json({ serviceAreas: rows, facilities: facilities.rows, count: rows.length });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/company/status', requireUser, allowRoles(...roleForCompany), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.status, c.review_note, c.created_at, c.legal_name,
                c.membership_tier, c.membership_status, c.subscription_period_end,
                COUNT(DISTINCT f.id)::int AS facility_count,
                COUNT(DISTINCT t.id)::int AS inventory_count
         FROM companies c
         LEFT JOIN storage_facilities f ON f.company_id = c.id
         LEFT JOIN tow_events t ON t.company_id = c.id AND t.release_status <> 'released'
         WHERE c.id = $1
         GROUP BY c.id`,
        [req.user.company_id],
      );
      res.json({ company: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/company/facilities', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({
      name: z.string().trim().min(2).max(120),
      address: z.string().trim().min(4).max(200),
      city: z.string().trim().min(2).max(100),
      state: stateSchema,
      postalCode: z.string().trim().min(3).max(12),
      phone: z.string().trim().min(7).max(30),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `INSERT INTO storage_facilities
          (company_id, name, address, city, state_code, postal_code, public_phone)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, name, city, state_code, postal_code`,
        [req.user.company_id, parsed.data.name, parsed.data.address, parsed.data.city,
          parsed.data.state, parsed.data.postalCode, parsed.data.phone],
      );
      await audit(req.user, 'facility.created', 'storage_facility', rows[0].id);
      res.status(201).json({ facility: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/company/facilities', requireUser, allowRoles(...roleForCompany), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, name, address, city, state_code, postal_code, public_phone
         FROM storage_facilities WHERE company_id = $1 ORDER BY created_at`,
        [req.user.company_id],
      );
      res.json({ facilities: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/company/inventory', requireUser, allowRoles(...roleForCompany), async (req, res, next) => {
    const parsed = validate(z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      beforeDate: z.string().date().optional(),
      beforeId: z.string().uuid().optional(),
    }).refine((value) => Boolean(value.beforeDate) === Boolean(value.beforeId), {
      message: 'Both cursor values are required.',
    }), req.query);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const values = [req.user.company_id];
    let driverFilter = '';
    let cursorFilter = '';
    if (req.user.role === 'driver') {
      values.push(req.user.id);
      driverFilter = ` AND t.created_by = $${values.length}`;
    }
    if (parsed.data.beforeDate && parsed.data.beforeId) {
      values.push(parsed.data.beforeDate, parsed.data.beforeId);
      cursorFilter = ` AND (t.tow_date, t.id) < ($${values.length - 1}::date, $${values.length}::uuid)`;
    }
    values.push(parsed.data.limit + 1);
    const limitParameter = values.length;
    try {
      const { rows } = await pool.query(
        `SELECT t.id, t.tracking_number, t.license_plate, t.registration_state, t.vin,
                t.make, t.model, t.vehicle_color, t.vehicle_year, t.county_name,
                t.tow_date, t.reason, t.release_status, t.storage_rate_cents,
                f.name AS facility_name,
                COALESCE((SELECT json_agg(json_build_object('id', p.id, 'mimeType', p.mime_type))
                          FROM tow_photos p WHERE p.tow_event_id = t.id AND p.company_id = t.company_id), '[]'::json) AS photos
         FROM tow_events t JOIN storage_facilities f
           ON f.id = t.facility_id AND f.company_id = t.company_id
         WHERE t.company_id = $1 AND t.release_status <> 'released'${driverFilter}${cursorFilter}
         ORDER BY t.tow_date DESC, t.id DESC LIMIT $${limitParameter}`,
        values,
      );
      const hasMore = rows.length > parsed.data.limit;
      const page = rows.slice(0, parsed.data.limit);
      const inventory = page.map((row) => ({
        ...row,
        estimatedStorageCents: calculateStorageCharge(row.storage_rate_cents, (Date.now() - new Date(row.tow_date).getTime()) / 86400000),
      }));
      const lastItem = page.at(-1);
      res.json({
        inventory,
        hasMore,
        nextCursor: hasMore && lastItem
          ? {
            beforeDate: new Date(lastItem.tow_date).toISOString().slice(0, 10),
            beforeId: lastItem.id,
          }
          : null,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/tows/:id/photos', photoRateLimiter, requireUser, allowRoles('company_owner', 'dispatcher', 'driver'), requireApprovedCompany, (req, res, next) => {
    photoUpload(req, res, async (uploadError) => {
      if (uploadError) return next(uploadError);
      if (!req.files?.length) return sendValidationError(res, 'Choose at least one JPEG, PNG, or WebP photo.');
      const signatureMatches = (file) => {
        const bytes = file.buffer;
        if (file.mimetype === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
        if (file.mimetype === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        if (file.mimetype === 'image/webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
        return false;
      };
      if (req.files.some((file) => !signatureMatches(file))) {
        return sendValidationError(res, 'Only valid JPEG, PNG, or WebP image files are accepted.');
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const event = await client.query(
          `SELECT id FROM tow_events
           WHERE id = $1 AND company_id = $2 AND ($3 <> 'driver' OR created_by = $4)`,
          [req.params.id, req.user.company_id, req.user.role, req.user.id],
        );
        if (!event.rowCount) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Vehicle record not found.' });
        }
        const photos = [];
        for (const file of req.files) {
          const result = await client.query(
            `INSERT INTO tow_photos (tow_event_id, company_id, mime_type, image_data)
             VALUES ($1, $2, $3, $4) RETURNING id, mime_type`,
            [req.params.id, req.user.company_id, file.mimetype, file.buffer],
          );
          photos.push(result.rows[0]);
        }
        await client.query(
          `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
           VALUES ($1, $2, 'tow.photos_uploaded', 'tow_event', $3, $4)`,
          [req.user.id, req.user.company_id, req.params.id, JSON.stringify({ count: photos.length })],
        );
        await client.query('COMMIT');
        res.status(201).json({ photos });
      } catch (error) {
        await client.query('ROLLBACK');
        next(error);
      } finally {
        client.release();
      }
    });
  });

  app.get('/api/tows/:id/photos/:photoId', requireUser, allowRoles(...roleForCompany), async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.mime_type, p.image_data
         FROM tow_photos p JOIN tow_events t
           ON t.id = p.tow_event_id AND t.company_id = p.company_id
         WHERE p.id = $1 AND p.tow_event_id = $2 AND p.company_id = $3
           AND ($4 <> 'driver' OR t.created_by = $5)`,
        [req.params.photoId, req.params.id, req.user.company_id, req.user.role, req.user.id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Photo not found.' });
      res.set({ 'Content-Type': rows[0].mime_type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      res.send(rows[0].image_data);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/tows', requireUser, allowRoles('company_owner', 'dispatcher', 'driver'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({
      facilityId: z.string().uuid(),
      licensePlate: z.string().trim().min(1).max(20),
      registrationState: stateSchema,
      vin: z.string().trim().min(5).max(30).optional().or(z.literal('')),
      make: z.string().trim().min(1).max(80),
      model: z.string().trim().min(1).max(80),
      color: z.string().trim().max(60).optional(),
      year: z.coerce.number().int().min(1886).max(2200).optional(),
      county: z.string().trim().min(2).max(100),
      towDate: z.string().date(),
      reason: z.string().trim().min(5).max(500),
      dailyRateCents: z.coerce.number().int().min(0).max(100000),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const facility = await client.query(
        'SELECT id FROM storage_facilities WHERE id = $1 AND company_id = $2',
        [parsed.data.facilityId, req.user.company_id],
      );
      if (!facility.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Choose a storage facility belonging to your company.' });
      }
      const duplicate = await client.query(
        `SELECT id, tracking_number, tow_date
         FROM tow_events
         WHERE company_id = $1
           AND release_status <> 'released'
           AND upper(license_plate) = upper($2)
           AND registration_state = $3
           AND tow_date BETWEEN ($4::date - INTERVAL '30 days') AND ($4::date + INTERVAL '30 days')
           AND ($5 = '' OR vin IS NOT NULL AND upper(vin) = upper($5))
         ORDER BY tow_date DESC LIMIT 5`,
        [
          req.user.company_id,
          normalizePlate(parsed.data.licensePlate),
          parsed.data.registrationState,
          parsed.data.towDate,
          parsed.data.vin ? normalizeVin(parsed.data.vin) : '',
        ],
      );
      const trackingNumber = makeTrackingNumber();
      const result = await client.query(
        `INSERT INTO tow_events
         (tracking_number, company_id, facility_id, created_by, license_plate, registration_state,
          vin, make, model, vehicle_color, vehicle_year, county_name, tow_date, reason, storage_rate_cents)
         VALUES ($1, $2, $3, $4, $5, $6, NULLIF($7, ''), $8, $9, NULLIF($10, ''),
          $11, $12, $13, $14, $15)
         RETURNING id, tracking_number`,
        [trackingNumber, req.user.company_id, parsed.data.facilityId, req.user.id,
          normalizePlate(parsed.data.licensePlate), parsed.data.registrationState,
          parsed.data.vin ? normalizeVin(parsed.data.vin) : '', parsed.data.make, parsed.data.model,
          parsed.data.color ?? '', parsed.data.year ?? null, parsed.data.county, parsed.data.towDate,
          parsed.data.reason, parsed.data.dailyRateCents],
      );
      await client.query(
        `INSERT INTO tow_activity_events
           (tow_event_id, company_id, actor_id, event_type, to_status)
         VALUES ($1, $2, $3, 'tow_recorded', 'awaiting_payment')`,
        [result.rows[0].id, req.user.company_id, req.user.id],
      );
      const matchingAlerts = await client.query(
        `SELECT a.id, a.email
         FROM missing_vehicle_alerts a
         WHERE a.matched_at IS NULL AND a.expires_at > now()
           AND ((a.license_plate IS NOT NULL AND upper(a.license_plate) = upper($1)
                 AND a.registration_state = $2)
             OR (a.vin IS NOT NULL AND $3 <> '' AND upper(a.vin) = upper($3)))
         FOR UPDATE`,
        [normalizePlate(parsed.data.licensePlate), parsed.data.registrationState,
          parsed.data.vin ? normalizeVin(parsed.data.vin) : ''],
      );
      if (matchingAlerts.rowCount) {
        const alertIds = matchingAlerts.rows.map((row) => row.id);
        await client.query('UPDATE missing_vehicle_alerts SET matched_at = now() WHERE id = ANY($1::uuid[])', [alertIds]);
        await client.query(
          `INSERT INTO alert_notifications (alert_id, tow_event_id, email)
           SELECT id, $2, email FROM missing_vehicle_alerts WHERE id = ANY($1::uuid[])
           ON CONFLICT (alert_id, tow_event_id) DO NOTHING`,
          [alertIds, result.rows[0].id],
        );
      }
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'tow.created', 'tow_event', $3, $4)`,
        [req.user.id, req.user.company_id, result.rows[0].id, JSON.stringify({ trackingNumber })],
      );
      if (duplicate.rowCount) {
        await client.query(
          `INSERT INTO fraud_events
           (company_id, tow_event_id, type, severity, details)
           VALUES ($1, $2, 'duplicate_tow_submission', 'high', $3)`,
          [
            req.user.company_id,
            result.rows[0].id,
            JSON.stringify({
              existingTrackingNumbers: duplicate.rows.map((row) => row.tracking_number),
              submittedTrackingNumber: trackingNumber,
            }),
          ],
        );
      }
      await client.query('COMMIT');
      res.status(201).json({
        tow: result.rows[0],
        alertMatches: matchingAlerts.rowCount,
        alertDelivery: matchingAlerts.rowCount ? 'queued' : 'none',
        fraudReview: duplicate.rowCount ? 'duplicate_possible' : null,
      });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.patch('/api/company/inventory/:id/status', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({ releaseStatus: z.enum(['awaiting_payment', 'ready_for_pickup', 'released']) }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT id, tracking_number, release_status
         FROM tow_events WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [req.params.id, req.user.company_id],
      );
      if (!current.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Vehicle record not found.' });
      }
      const previousStatus = current.rows[0].release_status;
      if (previousStatus !== parsed.data.releaseStatus) {
        if (parsed.data.releaseStatus === 'released') {
          const releaseReadiness = await client.query(
            `SELECT id
             FROM recovery_claims
             WHERE tow_event_id = $1 AND company_id = $2
               AND status = 'approved'
               AND ownership_evidence_verified = true
               AND balance_confirmed = true
               AND release_authorized = true
             ORDER BY id
             LIMIT 1
             FOR UPDATE`,
            [req.params.id, req.user.company_id],
          );
          if (!releaseReadiness.rowCount) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: 'Release requires an approved claim with verified ownership evidence, confirmed balance, and release authorization.',
            });
          }
        }
        const { rows } = await client.query(
          `UPDATE tow_events SET release_status = $1,
             released_at = CASE WHEN $1 = 'released' THEN now() ELSE NULL END
           WHERE id = $2 AND company_id = $3
           RETURNING id, tracking_number, release_status`,
          [parsed.data.releaseStatus, req.params.id, req.user.company_id],
        );
        await client.query(
          `INSERT INTO tow_activity_events
             (tow_event_id, company_id, actor_id, event_type, from_status, to_status)
           VALUES ($1, $2, $3, 'status_changed', $4, $5)`,
          [rows[0].id, req.user.company_id, req.user.id, previousStatus, rows[0].release_status],
        );
        await client.query(
          `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
           VALUES ($1, $2, 'tow.status_changed', 'tow_event', $3, $4)`,
          [req.user.id, req.user.company_id, rows[0].id, JSON.stringify({
            previousReleaseStatus: previousStatus,
            releaseStatus: rows[0].release_status,
          })],
        );
        await client.query('COMMIT');
        return res.json({ tow: rows[0] });
      }
      await client.query('COMMIT');
      res.json({ tow: current.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/company/inventory/:id/activity', requireUser, allowRoles('company_owner', 'dispatcher', 'driver'), requireApprovedCompany, async (req, res, next) => {
    const towId = z.string().uuid().safeParse(req.params.id);
    if (!towId.success) return sendValidationError(res, 'Choose a valid vehicle record.');
    try {
      const { rows } = await pool.query(
        `SELECT a.event_type, a.from_status, a.to_status, a.created_at,
                u.full_name AS actor_name
         FROM tow_activity_events a
         JOIN tow_events t ON t.id = a.tow_event_id AND t.company_id = a.company_id
         LEFT JOIN users u ON u.id = a.actor_id
         WHERE a.tow_event_id = $1 AND a.company_id = $2
           AND ($3 <> 'driver' OR t.created_by = $4)
         ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
        [towId.data, req.user.company_id, req.user.role, req.user.id],
      );
      if (!rows.length) return res.status(404).json({ error: 'Vehicle activity not found.' });
      res.json({ events: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/recovery/:trackingNumber/activity', publicSearchLimiter, async (req, res, next) => {
    if (!/^WTF-[A-F0-9]{12}$/.test(req.params.trackingNumber)) {
      return res.status(404).json({ error: 'Vehicle activity not found.' });
    }
    try {
      const { rows } = await pool.query(
        `SELECT a.event_type, a.from_status, a.to_status, a.created_at
         FROM tow_events t
         JOIN companies c ON c.id = t.company_id AND c.status = 'approved'
         JOIN tow_activity_events a
           ON a.tow_event_id = t.id AND a.company_id = t.company_id
         WHERE t.tracking_number = $1 AND t.release_status <> 'released'
         ORDER BY a.created_at DESC, a.id DESC LIMIT 100`,
        [req.params.trackingNumber],
      );
      if (!rows.length) return res.status(404).json({ error: 'Vehicle activity not found.' });
      res.set('Cache-Control', 'no-store');
      res.json({ events: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/company/recovery-claims', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.id, c.reference_number, c.claimant_name, c.claimant_email, c.claimant_phone,
                c.relationship, c.ownership_attestation, c.evidence_reference, c.status,
                c.review_note, c.created_at, c.reviewed_at,
                c.ownership_evidence_verified, c.ownership_evidence_verified_at,
                c.balance_confirmed, c.balance_confirmed_at,
                c.release_authorized, c.release_authorized_at,
                c.release_balance_cents,
                c.readiness_review_note,
                t.tracking_number, t.make, t.model, t.license_plate, t.registration_state
         FROM recovery_claims c JOIN tow_events t ON t.id = c.tow_event_id
         WHERE c.company_id = $1
         ORDER BY c.created_at DESC LIMIT 250`,
        [req.user.company_id],
      );
      res.json({ claims: rows });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/company/recovery-claims/:id/status', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const claimId = z.string().uuid().safeParse(req.params.id);
    if (!claimId.success) return sendValidationError(res, 'Choose a valid recovery claim.');
    const parsed = validate(z.object({
      status: z.enum(['needs_evidence', 'approved', 'rejected']),
      reviewNote: z.string().trim().min(3).max(1000),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `UPDATE recovery_claims SET status = $1, review_note = $2, reviewed_by = $3,
           reviewed_at = now()
         WHERE id = $4 AND company_id = $5
         RETURNING id, reference_number, status`,
        [parsed.data.status, parsed.data.reviewNote, req.user.id, claimId.data, req.user.company_id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Recovery claim not found.' });
      await audit(req.user, `recovery_claim.${parsed.data.status}`, 'recovery_claim', rows[0].id, {
        referenceNumber: rows[0].reference_number,
      });
      await pool.query(
        `INSERT INTO recovery_claim_notifications (claim_id, email, notification_type)
         SELECT id, claimant_email, $2::text
         FROM recovery_claims
         WHERE id = $1 AND claimant_email IS NOT NULL
         ON CONFLICT (claim_id, notification_type) DO NOTHING`,
        [rows[0].id, parsed.data.status],
      );
      res.json({ claim: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/company/recovery-claims/:id/readiness', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const claimId = z.string().uuid().safeParse(req.params.id);
    if (!claimId.success) return sendValidationError(res, 'Choose a valid recovery claim.');
    const parsed = validate(z.object({
      ownershipEvidenceVerified: z.boolean(),
      balanceConfirmed: z.boolean(),
      releaseAuthorized: z.boolean(),
      releaseBalanceCents: z.coerce.number().int().min(1).max(100000000).optional(),
      reviewNote: z.string().trim().min(3).max(1000),
    }).refine((value) => !value.releaseAuthorized
      || (value.ownershipEvidenceVerified && value.balanceConfirmed), {
      message: 'Ownership evidence and the release balance must be confirmed before release authorization.',
    }).refine((value) => value.ownershipEvidenceVerified && value.balanceConfirmed
      ? true : value.releaseAuthorized === false, {
      message: 'Clear release authorization before removing evidence or balance confirmation.',
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT id, status, ownership_evidence_verified, balance_confirmed, release_authorized,
                release_balance_cents
         FROM recovery_claims
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [claimId.data, req.user.company_id],
      );
      if (!current.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Recovery claim not found.' });
      }
      if (parsed.data.releaseAuthorized && current.rows[0].status !== 'approved') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'The recovery claim must be approved before release can be authorized.' });
      }
      if (parsed.data.balanceConfirmed
        && parsed.data.releaseBalanceCents === undefined
        && !current.rows[0].release_balance_cents) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'A positive release balance is required before confirming payment readiness.' });
      }
      const { rows } = await client.query(
        `UPDATE recovery_claims SET
           ownership_evidence_verified = $1,
           ownership_evidence_verified_at = CASE WHEN $1 THEN COALESCE(ownership_evidence_verified_at, now()) ELSE NULL END,
           ownership_evidence_verified_by = CASE WHEN $1 THEN COALESCE(ownership_evidence_verified_by, $6) ELSE NULL END,
           balance_confirmed = $2,
           balance_confirmed_at = CASE WHEN $2 THEN COALESCE(balance_confirmed_at, now()) ELSE NULL END,
           balance_confirmed_by = CASE WHEN $2 THEN COALESCE(balance_confirmed_by, $6) ELSE NULL END,
           release_authorized = $3,
           release_authorized_at = CASE WHEN $3 THEN COALESCE(release_authorized_at, now()) ELSE NULL END,
           release_authorized_by = CASE WHEN $3 THEN COALESCE(release_authorized_by, $6) ELSE NULL END,
           release_balance_cents = CASE WHEN $8::integer IS NULL
             THEN release_balance_cents ELSE $8::integer END,
           readiness_review_note = $4
         WHERE id = $5 AND company_id = $7
         RETURNING id, reference_number, ownership_evidence_verified, balance_confirmed,
                   release_authorized, release_balance_cents, readiness_review_note, status`,
        [
          parsed.data.ownershipEvidenceVerified,
          parsed.data.balanceConfirmed,
          parsed.data.releaseAuthorized,
          parsed.data.reviewNote,
          claimId.data,
          req.user.id,
          req.user.company_id,
          parsed.data.releaseBalanceCents ?? null,
        ],
      );
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'recovery_claim.readiness_updated', 'recovery_claim', $3, $4)`,
        [
          req.user.id,
          req.user.company_id,
          rows[0].id,
          JSON.stringify({
            ownershipEvidenceVerified: rows[0].ownership_evidence_verified,
            balanceConfirmed: rows[0].balance_confirmed,
            releaseAuthorized: rows[0].release_authorized,
            reviewNote: rows[0].readiness_review_note,
          }),
        ],
      );
      if (rows[0].status === 'approved'
        && rows[0].ownership_evidence_verified
        && rows[0].balance_confirmed
        && rows[0].release_authorized) {
        await client.query(
          `INSERT INTO recovery_claim_notifications (claim_id, email, notification_type)
           SELECT id, claimant_email, 'payment_ready'
           FROM recovery_claims
           WHERE id = $1 AND claimant_email IS NOT NULL
           ON CONFLICT (claim_id, notification_type) DO NOTHING`,
          [rows[0].id],
        );
      }
      await client.query('COMMIT');
      res.json({ claim: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.post('/api/property/incidents', requireUser, allowRoles('property_manager', 'company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({
      propertyName: z.string().trim().min(2).max(120),
      propertyAddress: z.string().trim().min(5).max(200),
      licensePlate: z.string().trim().min(1).max(20),
      registrationState: stateSchema,
      vin: z.string().trim().min(5).max(30).optional().or(z.literal('')),
      incidentDate: z.string().date(),
      reason: z.string().trim().min(5).max(500),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `INSERT INTO property_tow_requests
         (company_id, requested_by, property_name, property_address, license_plate,
          registration_state, vin, incident_date, reason)
         VALUES ($1, $2, $3, $4, $5, $6, NULLIF($7, ''), $8, $9)
         RETURNING id, status, created_at`,
        [
          req.user.company_id,
          req.user.id,
          parsed.data.propertyName,
          parsed.data.propertyAddress,
          normalizePlate(parsed.data.licensePlate),
          parsed.data.registrationState,
          parsed.data.vin ? normalizeVin(parsed.data.vin) : '',
          parsed.data.incidentDate,
          parsed.data.reason,
        ],
      );
      await audit(req.user, 'property_incident.submitted', 'property_tow_request', rows[0].id);
      res.status(201).json({ incident: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/property/incidents', requireUser, allowRoles('property_manager', 'company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.id, p.property_name, p.property_address, p.license_plate,
                p.registration_state, p.vin, p.incident_date, p.reason, p.status,
                p.review_note, p.created_at, p.reviewed_at,
                u.full_name AS requested_by_name
         FROM property_tow_requests p
         JOIN users u ON u.id = p.requested_by
         WHERE p.company_id = $1
           AND ($2 <> 'property_manager' OR p.requested_by = $3)
         ORDER BY p.created_at DESC LIMIT 250`,
        [req.user.company_id, req.user.role, req.user.id],
      );
      res.json({ incidents: rows });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/property/incidents/:id/status', requireUser, allowRoles('company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const incidentId = z.string().uuid().safeParse(req.params.id);
    if (!incidentId.success) return sendValidationError(res, 'Choose a valid property incident.');
    const parsed = validate(z.object({
      status: z.enum(['accepted', 'declined', 'completed']),
      reviewNote: z.string().trim().min(3).max(1000),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `UPDATE property_tow_requests SET status = $1, review_note = $2,
           reviewed_by = $3, reviewed_at = now()
         WHERE id = $4 AND company_id = $5
         RETURNING id, property_name, status`,
        [parsed.data.status, parsed.data.reviewNote, req.user.id, incidentId.data, req.user.company_id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Property incident not found.' });
      await audit(req.user, `property_incident.${parsed.data.status}`, 'property_tow_request', rows[0].id);
      res.json({ incident: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/law-enforcement/lookup', requireUser, allowRoles('law_enforcement', 'company_owner', 'dispatcher'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({
      trackingNumber: z.string().trim().regex(/^WTF-[A-F0-9]{12}$/).optional(),
      licensePlate: z.string().trim().min(1).max(20).optional(),
      registrationState: stateSchema.optional(),
      vin: z.string().trim().min(5).max(30).optional(),
    }).refine((value) =>
      value.trackingNumber || (value.licensePlate && value.registrationState) || value.vin,
      { message: 'Enter a tracking number, plate and state, or VIN.' },
    ), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const values = [req.user.company_id];
    const filters = [];
    if (parsed.data.trackingNumber) {
      values.push(parsed.data.trackingNumber);
      filters.push(`t.tracking_number = $${values.length}`);
    }
    if (parsed.data.licensePlate) {
      values.push(normalizePlate(parsed.data.licensePlate));
      filters.push(`upper(t.license_plate) = upper($${values.length})`);
      values.push(parsed.data.registrationState);
      filters.push(`t.registration_state = $${values.length}`);
    }
    if (parsed.data.vin) {
      values.push(normalizeVin(parsed.data.vin));
      filters.push(`upper(t.vin) = upper($${values.length})`);
    }
    try {
      const { rows } = await pool.query(
        `SELECT t.id, t.tracking_number, t.license_plate, t.registration_state, t.vin,
                t.make, t.model, t.vehicle_color, t.vehicle_year, t.tow_date, t.reason,
                t.release_status, f.name AS facility_name, f.address AS facility_address,
                f.city AS facility_city, f.state_code AS facility_state, f.postal_code,
                f.public_phone AS facility_phone
         FROM tow_events t JOIN storage_facilities f
           ON f.id = t.facility_id AND f.company_id = t.company_id
         WHERE t.company_id = $1 AND ${filters.join(' AND ')}
         ORDER BY t.tow_date DESC LIMIT 25`,
        values,
      );
      await audit(req.user, 'law_enforcement.lookup', 'tow_event', null, {
        matchedCount: rows.length,
        lookupType: parsed.data.trackingNumber ? 'tracking' : parsed.data.vin ? 'vin' : 'plate',
      });
      res.json({
        records: rows.map((row) => ({
          ...row,
          authorizationNotice: 'Use is restricted to authorized law-enforcement purpose. Verify identity and agency authority outside this system.',
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/company/users', requireUser, allowRoles('company_owner'), requireApprovedCompany, async (req, res, next) => {
    const parsed = validate(z.object({
      fullName: z.string().trim().min(2).max(120),
      email: emailSchema,
      password: passwordSchema,
      role: z.enum(['dispatcher', 'driver', 'property_manager', 'law_enforcement']),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const passwordHash = await hashPassword(parsed.data.password);
      const { rows } = await pool.query(
        `INSERT INTO users
           (company_id, email, password_hash, full_name, role, partner_access_approved)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, full_name, role, partner_access_approved`,
        [
          req.user.company_id,
          parsed.data.email,
          passwordHash,
          parsed.data.fullName,
          parsed.data.role,
          !['property_manager', 'law_enforcement'].includes(parsed.data.role),
        ],
      );
      await audit(req.user, 'user.created', 'user', rows[0].id, {
        role: rows[0].role,
        partnerAccessApproved: rows[0].partner_access_approved,
      });
      res.status(201).json({ user: rows[0] });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'An account already uses that email address.' });
      next(error);
    }
  });

  app.get('/api/company/users', requireUser, allowRoles('company_owner'), requireApprovedCompany, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, full_name, email, role, active, created_at,
                partner_access_approved, partner_access_reviewed_at, partner_access_review_note
         FROM users
         WHERE company_id = $1 AND role <> 'company_owner'
         ORDER BY created_at`,
        [req.user.company_id],
      );
      res.json({ users: rows });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/company/users/:id/active', requireUser, allowRoles('company_owner'), requireApprovedCompany, async (req, res, next) => {
    const userId = z.string().uuid().safeParse(req.params.id);
    if (!userId.success) return sendValidationError(res, 'Choose a valid team member.');
    const parsed = validate(z.object({ active: z.boolean() }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE users SET active = $1
         WHERE id = $2 AND company_id = $3 AND role <> 'company_owner'
         RETURNING id, full_name, email, role, active`,
        [parsed.data.active, userId.data, req.user.company_id],
      );
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Team member not found.' });
      }
      if (!parsed.data.active) {
        await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId.data]);
      }
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, $3, 'user', $4, $5)`,
        [
          req.user.id,
          req.user.company_id,
          parsed.data.active ? 'user.reactivated' : 'user.deactivated',
          userId.data,
          JSON.stringify({ role: result.rows[0].role }),
        ],
      );
      await client.query('COMMIT');
      res.json({ user: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/admin/companies', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT c.id, c.legal_name, c.phone, c.contact_email, c.status, c.review_note, c.created_at,
                c.membership_tier, c.membership_status, c.subscription_period_end,
                u.full_name AS owner_name,
                COALESCE(json_agg(json_build_object('state', a.state_code, 'county', a.county_name))
                  FILTER (WHERE a.id IS NOT NULL), '[]'::json) AS service_areas
         FROM companies c JOIN users u ON u.company_id = c.id AND u.role = 'company_owner'
         LEFT JOIN service_areas a ON a.company_id = c.id
         GROUP BY c.id, u.full_name ORDER BY c.created_at DESC`,
      );
      res.json({ companies: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/partner-access', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.full_name, u.email, u.role, u.partner_access_approved,
                u.partner_access_reviewed_at, u.partner_access_review_note, u.created_at,
                c.id AS company_id, c.legal_name AS company_name
         FROM users u
         JOIN companies c ON c.id = u.company_id
         WHERE u.role IN ('property_manager', 'law_enforcement')
         ORDER BY u.partner_access_approved ASC, u.created_at DESC`,
      );
      res.json({ partnerAccounts: rows });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/partner-access/:id', requireUser, allowRoles('administrator'), async (req, res, next) => {
    const userId = z.string().uuid().safeParse(req.params.id);
    if (!userId.success) return sendValidationError(res, 'Choose a valid partner account.');
    const parsed = validate(z.object({
      approved: z.boolean(),
      reviewNote: z.string().trim().min(3).max(500),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE users SET partner_access_approved = $1, partner_access_reviewed_at = now(),
           partner_access_reviewed_by = $2, partner_access_review_note = $3
         WHERE id = $4 AND role IN ('property_manager', 'law_enforcement')
         RETURNING id, company_id, role, partner_access_approved`,
        [parsed.data.approved, req.user.id, parsed.data.reviewNote, userId.data],
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Partner account not found.' });
      }
      await client.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId.data]);
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'partner_access.reviewed', 'user', $3, $4)`,
        [
          req.user.id,
          rows[0].company_id,
          rows[0].id,
          JSON.stringify({ role: rows[0].role, approved: parsed.data.approved, reviewNote: parsed.data.reviewNote }),
        ],
      );
      await client.query('COMMIT');
      res.json({ partnerAccount: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.patch('/api/admin/companies/:id/review', requireUser, allowRoles('administrator'), async (req, res, next) => {
    const parsed = validate(z.object({
      status: z.enum(['approved', 'rejected', 'suspended']),
      note: z.string().trim().max(500).optional(),
    }).refine((value) => value.status !== 'suspended' || (value.note?.length ?? 0) >= 3, {
      message: 'A suspension reason of at least 3 characters is required.',
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE companies SET status = $1, review_note = $2,
           approved_at = CASE WHEN $1 = 'approved' THEN now() ELSE NULL END
         WHERE id = $3 RETURNING id, legal_name, status`,
        [parsed.data.status, parsed.data.note ?? null, req.params.id],
      );
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Company not found.' });
      }
      if (parsed.data.status === 'suspended') {
        await client.query(
          `DELETE FROM auth_sessions
           WHERE user_id IN (SELECT id FROM users WHERE company_id = $1)`,
          [rows[0].id],
        );
      }
      await client.query(
        `INSERT INTO audit_log (actor_id, company_id, action, entity_type, entity_id, details)
         VALUES ($1, NULL, $2, 'company', $3, $4)`,
        [
          req.user.id,
          `company.${parsed.data.status}`,
          rows[0].id,
          JSON.stringify({ note: parsed.data.note ?? null }),
        ],
      );
      await client.query('COMMIT');
      res.json({ company: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  });

  app.get('/api/admin/audit', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT l.action, l.entity_type, l.entity_id, l.details, l.created_at,
                u.email AS actor_email, c.legal_name AS company_name
         FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
         LEFT JOIN companies c ON c.id = l.company_id
         ORDER BY l.created_at DESC LIMIT 200`,
      );
      res.json({ auditLog: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/alerts', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT status, COUNT(*)::int AS count
         FROM alert_notifications GROUP BY status ORDER BY status`,
      );
      res.json({ deliveryQueue: rows });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/fraud-events', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT f.id, f.type, f.severity, f.status, f.details, f.review_note,
                f.created_at, f.reviewed_at, f.tow_event_id,
                c.legal_name AS company_name, u.email AS reviewed_by_email
         FROM fraud_events f
         JOIN companies c ON c.id = f.company_id
         LEFT JOIN users u ON u.id = f.reviewed_by
         ORDER BY
           CASE f.severity WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
           f.created_at DESC LIMIT 250`,
      );
      res.json({ fraudEvents: rows });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/fraud-events/:id/status', requireUser, allowRoles('administrator'), async (req, res, next) => {
    const eventId = z.string().uuid().safeParse(req.params.id);
    if (!eventId.success) return sendValidationError(res, 'Choose a valid fraud event.');
    const parsed = validate(z.object({
      status: z.enum(['investigating', 'cleared', 'confirmed']),
      reviewNote: z.string().trim().min(3).max(1000),
    }), req.body);
    if (parsed.error) return sendValidationError(res, parsed.error);
    try {
      const { rows } = await pool.query(
        `UPDATE fraud_events SET status = $1, review_note = $2, reviewed_by = $3,
           reviewed_at = now()
         WHERE id = $4
         RETURNING id, type, status`,
        [parsed.data.status, parsed.data.reviewNote, req.user.id, eventId.data],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Fraud event not found.' });
      await audit(req.user, `fraud_event.${parsed.data.status}`, 'fraud_event', rows[0].id, {
        type: rows[0].type,
      });
      res.json({ fraudEvent: rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/reporting', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const [companies, tows, claims, incidents, fraud] = await Promise.all([
        pool.query(`SELECT status, COUNT(*)::int AS count FROM companies GROUP BY status ORDER BY status`),
        pool.query(`SELECT COUNT(*)::int AS total,
                           COUNT(*) FILTER (WHERE tow_date >= current_date - INTERVAL '30 days')::int AS last_30_days,
                           COUNT(*) FILTER (WHERE release_status = 'released')::int AS released
                    FROM tow_events`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM recovery_claims GROUP BY status ORDER BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM property_tow_requests GROUP BY status ORDER BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM fraud_events GROUP BY status ORDER BY status`),
      ]);
      res.json({
        reporting: {
          companiesByStatus: companies.rows,
          tows: tows.rows[0],
          claimsByStatus: claims.rows,
          propertyIncidentsByStatus: incidents.rows,
          fraudByStatus: fraud.rows,
          generatedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/reporting.csv', requireUser, allowRoles('administrator'), async (_req, res, next) => {
    try {
      const [companies, tows, claims, incidents, fraud] = await Promise.all([
        pool.query(`SELECT status, COUNT(*)::int AS count FROM companies GROUP BY status ORDER BY status`),
        pool.query(`SELECT COUNT(*)::int AS total,
                           COUNT(*) FILTER (WHERE tow_date >= current_date - INTERVAL '30 days')::int AS last_30_days,
                           COUNT(*) FILTER (WHERE release_status = 'released')::int AS released
                    FROM tow_events`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM recovery_claims GROUP BY status ORDER BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM property_tow_requests GROUP BY status ORDER BY status`),
        pool.query(`SELECT status, COUNT(*)::int AS count FROM fraud_events GROUP BY status ORDER BY status`),
      ]);
      const rows = [['category', 'status', 'count']];
      for (const row of companies.rows) rows.push(['companies', row.status, row.count]);
      rows.push(['tows', 'total', tows.rows[0].total]);
      rows.push(['tows', 'last_30_days', tows.rows[0].last_30_days]);
      rows.push(['tows', 'released', tows.rows[0].released]);
      for (const row of claims.rows) rows.push(['recovery_claims', row.status, row.count]);
      for (const row of incidents.rows) rows.push(['property_incidents', row.status, row.count]);
      for (const row of fraud.rows) rows.push(['fraud_events', row.status, row.count]);
      const csv = rows.map((row) => row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(',')).join('\r\n');
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="wtf-towed-network-report.csv"',
        'Cache-Control': 'private, no-store',
      });
      res.send(csv);
    } catch (error) {
      next(error);
    }
  });

  app.use((err, _req, res, _next) => {
    console.error('Request failed:', err);
    if (res.headersSent) return;
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_FILE_COUNT' ? 413 : 400;
      return res.status(status).json({ error: 'Upload limited to five photos, each no larger than 5 MB.' });
    }
    res.status(500).json({ error: 'The request could not be completed.' });
  });

  return app;
}
