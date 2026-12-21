import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { hashPassword, hashSessionToken } from '../src/domain.js';

let server;
let baseUrl;
let queryCount;
let searchRecordQueryCount;

before(async () => {
  queryCount = 0;
  searchRecordQueryCount = 0;
  const rateLimitHits = new Map();
  const pool = {
    async query(sql, values = []) {
      queryCount += 1;
      if (sql.includes('INSERT INTO search_rate_limits')) {
        const [key, windowMs] = values;
        const totalHits = (rateLimitHits.get(key) ?? 0) + 1;
        rateLimitHits.set(key, totalHits);
        return {
          rows: [{ total_hits: totalHits, expires_at: new Date(Date.now() + windowMs) }],
        };
      }
      if (sql.includes('FROM tow_events t')) {
        searchRecordQueryCount += 1;
        return {
          rows: [{
            license_plate: 'SECRET-PLATE',
            vin: 'SECRET-VIN',
            address: 'Private street address',
            make: 'Toyota',
            model: 'Camry',
            vehicle_color: 'Silver',
            county_name: 'Richland',
            registration_state: 'SC',
            tow_date: '2026-12-01',
            release_status: 'awaiting_payment',
            tracking_number: 'WTF-0123456789AB',
            company_name: 'Approved Towing',
            company_phone: '803-555-0100',
            facility_city: 'Columbia',
            facility_state: 'SC',
            facility_phone: '803-555-0101',
          }],
        };
      }
      return { rows: [] };
    },
  };
  server = createServer(createApp({ pool, sessionSecret: 's'.repeat(32) }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('public search results omit plates, VINs, and exact storage addresses', async () => {
  const response = await fetch(`${baseUrl}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ licensePlate: 'ABC123', registrationState: 'SC' }),
  });
  assert.equal(response.status, 200);
  const responseBody = await response.text();
  assert.match(responseBody, /Approved Towing/);
  assert.match(responseBody, /Columbia, SC/);
  assert.doesNotMatch(responseBody, /SECRET-PLATE|SECRET-VIN|Private street address/);
});

test('public searches require a sufficiently specific identifier', async () => {
  const previousSearchRecordQueryCount = searchRecordQueryCount;
  const response = await fetch(`${baseUrl}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ make: 'Toyota' }),
  });
  assert.equal(response.status, 400);
  assert.equal(searchRecordQueryCount, previousSearchRecordQueryCount);
});

test('public search quotas are shared and stop requests after twenty per window', async () => {
  for (let request = 0; request < 18; request += 1) {
    const response = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ licensePlate: 'ABC123', registrationState: 'SC' }),
    });
    assert.equal(response.status, 200);
  }
  const limited = await fetch(`${baseUrl}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ licensePlate: 'ABC123', registrationState: 'SC' }),
  });
  assert.equal(limited.status, 429);
});

test('rejects cross-origin state-changing requests', async () => {
  const response = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
  });
  assert.equal(response.status, 403);
});

test('keeps company inventory behind authentication', async () => {
  const response = await fetch(`${baseUrl}/api/company/inventory`);
  assert.equal(response.status, 401);
});

test('company registration commits with a UUID-typed company audit reference', async () => {
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const ownerId = 'd1100000-0000-4000-8000-000000000001';
  let auditStatement;
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
          if (sql.includes('INSERT INTO companies')) return { rows: [{ id: companyId }] };
          if (sql.includes('INSERT INTO users')) return { rows: [{ id: ownerId }] };
          if (sql.includes('INSERT INTO service_areas')) return { rows: [] };
          if (sql.includes('INSERT INTO audit_log')) {
            auditStatement = sql;
            return { rows: [] };
          }
          throw new Error(`Unexpected SQL in company registration test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const registrationServer = createServer(createApp({ pool, sessionSecret: 'r'.repeat(32) }));
  await new Promise((resolve) => registrationServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${registrationServer.address().port}/api/auth/register-company`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        legalName: 'Test Towing Company',
        phone: '803-555-0100',
        contactEmail: 'contact@example.test',
        fullName: 'Test Owner',
        email: 'owner@example.test',
        password: 'a unique test password',
        state: 'SC',
        counties: ['Lexington', 'Richland'],
      }),
    });
    assert.equal(response.status, 201);
    assert.match((await response.json()).message, /Registration received/);
    assert.match(auditStatement, /\(\$2::uuid\)::text/);
  } finally {
    await new Promise((resolve) => registrationServer.close(resolve));
  }
});

test('suspended companies cannot create a new sign-in session', async () => {
  const sessionSecret = 'b'.repeat(32);
  const userId = 'd7100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let sessionCreated = false;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: userId,
            password_hash: passwordHash,
            role: 'company_owner',
            partner_access_approved: true,
            company_status: 'suspended',
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        sessionCreated = true;
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in suspended-login test: ${sql}`);
    },
  };
  const suspendedServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => suspendedServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${suspendedServer.address().port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /company account is suspended/);
    assert.equal(sessionCreated, false);
  } finally {
    await new Promise((resolve) => suspendedServer.close(resolve));
  }
});

test('public activity lookup exposes only status milestones for an active approved record', async () => {
  let activityQuery;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('INSERT INTO search_rate_limits')) {
        return { rows: [{ total_hits: 1, expires_at: new Date(Date.now() + values[1]) }] };
      }
      if (sql.includes('FROM tow_events t') && sql.includes('JOIN tow_activity_events a')) {
        activityQuery = sql;
        assert.deepEqual(values, ['WTF-0123456789AB']);
        return {
          rows: [{
            event_type: 'status_changed',
            from_status: 'awaiting_payment',
            to_status: 'ready_for_pickup',
            created_at: '2026-12-15T12:00:00.000Z',
          }],
        };
      }
      throw new Error(`Unexpected SQL in public activity test: ${sql}`);
    },
  };
  const publicServer = createServer(createApp({ pool, sessionSecret: 'c'.repeat(32) }));
  await new Promise((resolve) => publicServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${publicServer.address().port}/api/recovery/WTF-0123456789AB/activity`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].to_status, 'ready_for_pickup');
    assert.equal('actor_name' in body.events[0], false);
    assert.match(activityQuery, /c\.status = 'approved'/);
    assert.match(activityQuery, /t\.release_status <> 'released'/);
    const invalid = await fetch(`http://127.0.0.1:${publicServer.address().port}/api/recovery/NOT-A-TRACKING-NUMBER/activity`);
    assert.equal(invalid.status, 404);
  } finally {
    await new Promise((resolve) => publicServer.close(resolve));
  }
});

test('administrator suspension requires a reason and writes it to the audit log', async () => {
  const sessionSecret = 'a'.repeat(32);
  const adminId = 'd6100000-0000-4000-8000-000000000001';
  const companyId = 'c6100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let auditValues;
  let revokedCompanySessions = false;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: adminId,
            password_hash: passwordHash,
            role: 'administrator',
            partner_access_approved: true,
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) return { rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: adminId,
            company_id: null,
            email: 'admin@example.com',
            full_name: 'Administrator',
            role: 'administrator',
            active: true,
            partner_access_approved: true,
          }],
        };
      }
      if (sql.includes('UPDATE companies SET status')) {
        assert.equal(values[0], 'suspended');
        assert.equal(values[1], 'Business verification expired');
        assert.equal(values[2], companyId);
        return { rows: [{ id: companyId, legal_name: 'Operator LLC', status: 'suspended' }] };
      }
      if (sql.includes('INSERT INTO audit_log')) {
        auditValues = values;
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in company suspension test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
          if (sql.includes('UPDATE companies SET status')) {
            assert.equal(values[0], 'suspended');
            assert.equal(values[1], 'Business verification expired');
            assert.equal(values[2], companyId);
            return { rows: [{ id: companyId, legal_name: 'Operator LLC', status: 'suspended' }] };
          }
          if (sql.includes('DELETE FROM auth_sessions')) {
            assert.equal(values[0], companyId);
            revokedCompanySessions = true;
            return { rowCount: 3, rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) {
            auditValues = values;
            return { rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in company suspension test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const adminServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  const serverUrl = `http://127.0.0.1:${adminServer.address().port}`;
  try {
    const login = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const missingReason = await fetch(`${serverUrl}/api/admin/companies/${companyId}/review`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'suspended' }),
    });
    assert.equal(missingReason.status, 400);
    assert.equal(auditValues, undefined);

    const suspension = await fetch(`${serverUrl}/api/admin/companies/${companyId}/review`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'suspended', note: 'Business verification expired' }),
    });
    assert.equal(suspension.status, 200);
    assert.equal((await suspension.json()).company.status, 'suspended');
    assert.equal(auditValues[1], 'company.suspended');
    assert.deepEqual(JSON.parse(auditValues[3]), { note: 'Business verification expired' });
    assert.equal(revokedCompanySessions, true);
  } finally {
    await new Promise((resolve) => adminServer.close(resolve));
  }
});

test('serves the installable PWA shell', async () => {
  const [page, manifest, worker] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(`${baseUrl}/manifest.webmanifest`),
    fetch(`${baseUrl}/sw.js`),
  ]);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.match(pageHtml, /WTF TOWED/);
  assert.match(pageHtml, /id="check-claim-status"/);
  assert.equal(manifest.status, 200);
  assert.equal(worker.status, 200);
  assert.match(await manifest.text(), /"display": "standalone"/);
  assert.match(await worker.text(), /wtf-towed-shell-v2/);
});

test('login creates an opaque session and inventory reads stay company-scoped', async () => {
  const sessionSecret = 'p'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const userId = 'd1100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedSessionHash;
  let inventoryCompanyId;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: values[0] === 'owner@example.com' ? [{ id: userId, password_hash: passwordHash }] : [] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return savedSessionHash === values[0] ? {
          rows: [{
            id: userId, company_id: companyId, email: 'owner@example.com', full_name: 'Owner',
            role: 'company_owner', active: true, company_status: 'approved', company_name: 'Operator',
          }],
        } : { rows: [] };
      }
      if (sql.includes('FROM tow_events t JOIN storage_facilities')) {
        inventoryCompanyId = values[0];
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in auth test: ${sql}`);
    },
  };
  const authServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  const authUrl = `http://127.0.0.1:${authServer.address().port}`;
  try {
    const login = await fetch(`${authUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'OWNER@example.com', password: 'correct horse battery staple' }),
    });

    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const sessionToken = cookie.split('=')[1];
    assert.notEqual(savedSessionHash, sessionToken);
    assert.equal(savedSessionHash, hashSessionToken(sessionToken, sessionSecret));

    const inventory = await fetch(`${authUrl}/api/company/inventory`, { headers: { cookie } });
    assert.equal(inventory.status, 200);
    assert.equal(inventoryCompanyId, companyId);

    const administratorEndpoint = await fetch(`${authUrl}/api/admin/companies`, { headers: { cookie } });
    assert.equal(administratorEndpoint.status, 403);
  } finally {
    await new Promise((resolve) => authServer.close(resolve));
  }
});

test('company subscription checkout uses the configured plan price, not caller input', async () => {
  const sessionSecret = 'b'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const userId = 'd1100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  const expectedPriceId = 'price_configured_professional';
  let savedSessionHash;
  let checkoutArguments;
  let userRole = 'company_owner';
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: userId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: userId,
            company_id: companyId,
            email: 'owner@example.com',
            full_name: 'Owner',
            role: userRole,
            active: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      if (sql.includes('SELECT id, legal_name, contact_email, stripe_customer_id')) {
        return {
          rows: [{
            id: companyId,
            legal_name: 'Operator LLC',
            contact_email: 'owner@example.com',
            stripe_customer_id: null,
            stripe_subscription_id: null,
            membership_status: 'free',
          }],
        };
      }
      if (sql.includes('UPDATE companies SET stripe_customer_id')) {
        return { rows: [{ stripe_customer_id: 'cus_configured' }] };
      }
      if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
      throw new Error(`Unexpected SQL in billing checkout test: ${sql}`);
    },
  };
  const stripe = {
    customers: {
      async create(customer, options) {
        assert.equal(customer.metadata.company_id, companyId);
        assert.equal(options.idempotencyKey, `wtf-towed-company-${companyId}`);
        return { id: 'cus_configured' };
      },
    },
    checkout: {
      sessions: {
        async create(options) {
          checkoutArguments = options;
          return { url: 'https://checkout.stripe.com/session-test' };
        },
      },
    },
  };
  const billingServer = createServer(createApp({
    pool,
    sessionSecret,
    stripe,
    stripeWebhookSecret: 'whsec_test',
    stripePriceIds: { professional: expectedPriceId, enterprise: null },
    appBaseUrl: 'https://wtftowed.example',
  }));
  await new Promise((resolve) => billingServer.listen(0, '127.0.0.1', resolve));
  const billingUrl = `http://127.0.0.1:${billingServer.address().port}`;
  try {
    const login = await fetch(`${billingUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const checkout = await fetch(`${billingUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'professional', priceId: 'price_attacker_controlled' }),
    });
    assert.equal(checkout.status, 200);
    assert.equal((await checkout.json()).url, 'https://checkout.stripe.com/session-test');
    assert.deepEqual(checkoutArguments.line_items, [{ price: expectedPriceId, quantity: 1 }]);
    assert.deepEqual(checkoutArguments.metadata, { company_id: companyId, plan_key: 'professional' });

    const missingPlan = await fetch(`${billingUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'enterprise' }),
    });
    assert.equal(missingPlan.status, 503);

    userRole = 'driver';
    const driverCheckout = await fetch(`${billingUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ plan: 'professional' }),
    });
    assert.equal(driverCheckout.status, 403);
    assert.deepEqual(checkoutArguments.line_items, [{ price: expectedPriceId, quantity: 1 }]);
    assert.notEqual(savedSessionHash, cookie.split('=')[1]);
  } finally {
    await new Promise((resolve) => billingServer.close(resolve));
  }
});

test('company owners can deactivate only their own team and deactivation revokes sessions', async () => {
  const sessionSecret = 'u'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const ownerId = 'd1100000-0000-4000-8000-000000000001';
  const employeeId = 'e1100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedSessionHash;
  let employeeActive = true;
  let revokedForUser = null;
  let updateCompanyId = null;
  let partnerAccessApproved;
  let createdUserAudit;

  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: ownerId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO users')) {
        partnerAccessApproved = values[5];
        return {
          rows: [{
            id: 'e3100000-0000-4000-8000-000000000001',
            email: values[1],
            full_name: values[3],
            role: values[4],
            partner_access_approved: values[5],
          }],
        };
      }
      if (sql.includes('INSERT INTO audit_log')) {
        createdUserAudit = values;
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return savedSessionHash === values[0] ? {
          rows: [{
            id: ownerId,
            company_id: companyId,
            email: 'owner@example.com',
            full_name: 'Owner',
            role: 'company_owner',
            active: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        } : { rows: [] };
      }
      if (sql.includes('FROM users') && sql.includes("role <> 'company_owner'")) {
        assert.equal(values[0], companyId);
        return {
          rows: [{
            id: employeeId,
            full_name: 'Dispatcher',
            email: 'dispatcher@example.com',
            role: 'dispatcher',
            active: employeeActive,
          }],
        };
      }
      throw new Error(`Unexpected SQL in team-management test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('UPDATE users SET active')) {
            employeeActive = values[0];
            updateCompanyId = values[2];
            return {
              rowCount: values[1] === employeeId && values[2] === companyId ? 1 : 0,
              rows: values[1] === employeeId && values[2] === companyId
                ? [{ id: employeeId, role: 'dispatcher', active: employeeActive }]
                : [],
            };
          }
          if (sql.includes('DELETE FROM auth_sessions WHERE user_id')) {
            revokedForUser = values[0];
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
          throw new Error(`Unexpected transactional SQL in team-management test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const teamServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => teamServer.listen(0, '127.0.0.1', resolve));
  const teamUrl = `http://127.0.0.1:${teamServer.address().port}`;
  try {
    const login = await fetch(`${teamUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const list = await fetch(`${teamUrl}/api/company/users`, { headers: { cookie } });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).users[0].id, employeeId);

    const partner = await fetch(`${teamUrl}/api/company/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Partner Officer',
        email: 'officer@example.com',
        password: 'temporary-password-123',
        role: 'law_enforcement',
      }),
    });
    assert.equal(partner.status, 201);
    assert.equal((await partner.json()).user.partner_access_approved, false);
    assert.equal(partnerAccessApproved, false);
    assert.equal(JSON.parse(createdUserAudit[5]).partnerAccessApproved, false);

    const deactivated = await fetch(`${teamUrl}/api/company/users/${employeeId}/active`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(deactivated.status, 200);
    assert.equal((await deactivated.json()).user.active, false);
    assert.equal(employeeActive, false);
    assert.equal(revokedForUser, employeeId);
    assert.equal(updateCompanyId, companyId);

    const wrongCompanyMember = await fetch(`${teamUrl}/api/company/users/e2100000-0000-4000-8000-000000000001/active`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(wrongCompanyMember.status, 404);
  } finally {
    await new Promise((resolve) => teamServer.close(resolve));
  }
});

test('driver inventory uses company-scoped keyset pagination and only includes the driver’s own tows', async () => {
  const sessionSecret = 'v'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const driverId = 'd1100000-0000-4000-8000-000000000001';
  const towIds = [
    'e1100000-0000-4000-8000-000000000003',
    'e1100000-0000-4000-8000-000000000002',
    'e1100000-0000-4000-8000-000000000001',
  ];
  const dates = ['2026-12-09', '2026-12-08', '2026-12-07'];
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedSessionHash;
  const inventoryQueries = [];
  let photoReadQuery;
  let photoUploadQuery;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: driverId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: driverId,
            company_id: companyId,
            email: 'driver@example.com',
            full_name: 'Driver',
            role: 'driver',
            active: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      if (sql.includes('FROM tow_events t JOIN storage_facilities f')) {
        inventoryQueries.push({ sql, values });
        const cursorIndex = values.findIndex((value) => value === dates[1]);
        const start = cursorIndex >= 0 ? 2 : 0;
        const end = cursorIndex >= 0 ? 3 : 3;
        return {
          rows: towIds.slice(start, end).map((id, index) => {
            const rowIndex = start + index;
            return {
              id,
              tracking_number: `WTF-${String(rowIndex + 1).padStart(12, '0')}`,
              license_plate: `TEST${rowIndex + 1}`,
              registration_state: 'SC',
              make: 'Test',
              model: 'Vehicle',
              county_name: 'Richland',
              tow_date: dates[rowIndex],
              release_status: 'awaiting_payment',
              storage_rate_cents: 0,
              facility_name: 'Test facility',
              photos: [],
            };
          }),
        };
      }
      if (sql.includes('FROM tow_photos p JOIN tow_events t')) {
        photoReadQuery = { sql, values };
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in driver inventory test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT id FROM tow_events')) {
            photoUploadQuery = { sql, values };
            return { rowCount: 0, rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in driver inventory test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const driverServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => driverServer.listen(0, '127.0.0.1', resolve));
  const driverUrl = `http://127.0.0.1:${driverServer.address().port}`;
  try {
    const login = await fetch(`${driverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'driver@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const firstPage = await fetch(`${driverUrl}/api/company/inventory?limit=2`, { headers: { cookie } });
    const firstResult = await firstPage.json();
    assert.equal(firstPage.status, 200);
    assert.equal(firstResult.inventory.length, 2);
    assert.equal(firstResult.hasMore, true);
    assert.deepEqual(firstResult.nextCursor, { beforeDate: dates[1], beforeId: towIds[1] });
    assert.match(inventoryQueries[0].sql, /t\.company_id = \$1/);
    assert.match(inventoryQueries[0].sql, /t\.created_by = \$2/);
    assert.equal(inventoryQueries[0].values[0], companyId);
    assert.equal(inventoryQueries[0].values[1], driverId);

    const params = new URLSearchParams(firstResult.nextCursor);
    const secondPage = await fetch(`${driverUrl}/api/company/inventory?limit=2&${params}`, { headers: { cookie } });
    const secondResult = await secondPage.json();
    assert.equal(secondPage.status, 200);
    assert.equal(secondResult.inventory.length, 1);
    assert.equal(secondResult.hasMore, false);
    assert.equal(secondResult.nextCursor, null);
    assert.match(inventoryQueries[1].sql, /\(t\.tow_date, t\.id\) < \(\$3::date, \$4::uuid\)/);
    assert.equal(inventoryQueries[1].values[2], dates[1]);
    assert.equal(inventoryQueries[1].values[3], towIds[1]);
    assert.ok(savedSessionHash);

    const privatePhotoId = 'f1100000-0000-4000-8000-000000000001';
    const foreignTowPhoto = await fetch(`${driverUrl}/api/tows/${towIds[2]}/photos/${privatePhotoId}`, { headers: { cookie } });
    assert.equal(foreignTowPhoto.status, 404);
    assert.match(photoReadQuery.sql, /t\.created_by = \$5/);
    assert.deepEqual(photoReadQuery.values.slice(2), [companyId, 'driver', driverId]);

    const photoForm = new FormData();
    photoForm.append('photos', new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }), 'tow.png');
    const foreignTowUpload = await fetch(`${driverUrl}/api/tows/${towIds[2]}/photos`, {
      method: 'POST',
      headers: { cookie },
      body: photoForm,
    });
    assert.equal(foreignTowUpload.status, 404);
    assert.match(photoUploadQuery.sql, /created_by = \$4/);
    assert.deepEqual(photoUploadQuery.values, [towIds[2], companyId, 'driver', driverId]);
  } finally {
    await new Promise((resolve) => driverServer.close(resolve));
  }
});

test('recovery readiness requires evidence and balance before release authorization', async () => {
  const sessionSecret = 'e'.repeat(32);
  const companyId = 'c8100000-0000-4000-8000-000000000001';
  const ownerId = 'd9100000-0000-4000-8000-000000000001';
  const claimId = 'ea100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedReadiness;
  let readinessNotification = false;
  let claimStatus = 'submitted';
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: ownerId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) return { rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: ownerId,
            company_id: companyId,
            email: 'owner@example.com',
            full_name: 'Tow Owner',
            role: 'company_owner',
            active: true,
            partner_access_approved: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      throw new Error(`Unexpected SQL in recovery readiness test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
          if (sql.includes('SELECT id, status, ownership_evidence_verified')) {
            assert.equal(values[0], claimId);
            assert.equal(values[1], companyId);
            return { rows: [{
              id: claimId,
              status: claimStatus,
              ownership_evidence_verified: false,
              balance_confirmed: false,
              release_authorized: false,
              release_balance_cents: 25000,
            }] };
          }
          if (sql.includes('UPDATE recovery_claims SET')) {
            savedReadiness = values;
            return {
              rows: [{
                id: claimId,
                reference_number: 'CLM-0123456789',
                status: claimStatus,
                ownership_evidence_verified: values[0],
                balance_confirmed: values[1],
                release_authorized: values[2],
                readiness_review_note: values[3],
              }],
            };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
          if (sql.includes('INSERT INTO recovery_claim_notifications')) {
            readinessNotification = true;
            assert.equal(values[0], claimId);
            return { rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in recovery readiness test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const readinessServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => readinessServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${readinessServer.address().port}`;
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const unauthorized = await fetch(`${baseUrl}/api/company/recovery-claims/${claimId}/readiness`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        ownershipEvidenceVerified: true,
        balanceConfirmed: false,
        releaseAuthorized: true,
        reviewNote: 'Evidence verified but balance not confirmed',
      }),
    });
    assert.equal(unauthorized.status, 400);
    assert.match((await unauthorized.json()).error, /Ownership evidence and the release balance/);

    const unapproved = await fetch(`${baseUrl}/api/company/recovery-claims/${claimId}/readiness`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        ownershipEvidenceVerified: true,
        balanceConfirmed: true,
        releaseAuthorized: true,
        releaseBalanceCents: 25000,
        reviewNote: 'Evidence and balance verified for release',
      }),
    });
    assert.equal(unapproved.status, 409);
    assert.match((await unapproved.json()).error, /claim must be approved/);
    assert.equal(savedReadiness, undefined);
    claimStatus = 'approved';

    const verified = await fetch(`${baseUrl}/api/company/recovery-claims/${claimId}/readiness`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        ownershipEvidenceVerified: true,
        balanceConfirmed: true,
        releaseAuthorized: true,
        reviewNote: 'Evidence and balance verified for release',
      }),
    });
    assert.equal(verified.status, 200);
    assert.equal(savedReadiness[0], true);
    assert.equal(savedReadiness[1], true);
    assert.equal(savedReadiness[2], true);
    assert.equal((await verified.json()).claim.release_authorized, true);
    assert.equal(readinessNotification, true);
  } finally {
    await new Promise((resolve) => readinessServer.close(resolve));
  }
});

test('approved recovery claim can create a server-priced Stripe payment checkout', async () => {
  const claimId = 'e2100000-0000-4000-8000-000000000001';
  const towId = 'd2100000-0000-4000-8000-000000000001';
  const companyId = 'c2100000-0000-4000-8000-000000000001';
  const paymentId = 'f2100000-0000-4000-8000-000000000001';
  let checkoutArguments;
  const pool = {
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
          if (sql.includes('FROM recovery_claims c') && sql.includes('FOR UPDATE OF c')) {
            return {
              rows: [{
                id: claimId,
                tow_event_id: towId,
                company_id: companyId,
                claimant_email: 'claimant@example.com',
                status: 'approved',
                ownership_evidence_verified: true,
                balance_confirmed: true,
                release_authorized: true,
                release_balance_cents: 25000,
                tracking_number: 'WTF-0123456789AB',
                release_status: 'ready_for_pickup',
                company_status: 'approved',
              }],
            };
          }
          if (sql.includes('FROM recovery_payments')) {
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO recovery_payments')) {
            assert.equal(values[3], 25000);
            return { rows: [{ id: paymentId }] };
          }
          if (sql.includes('UPDATE recovery_payments SET stripe_session_id')) {
            assert.equal(values[0], paymentId);
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
          throw new Error(`Unexpected transactional SQL in recovery payment test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const stripe = {
    checkout: {
      sessions: {
        async create(options) {
          checkoutArguments = options;
          return { id: 'cs_recovery_test', url: 'https://checkout.stripe.com/recovery-test' };
        },
      },
    },
  };
  const paymentServer = createServer(createApp({
    pool,
    sessionSecret: 'f'.repeat(32),
    stripe,
    stripeWebhookSecret: 'whsec_recovery',
    appBaseUrl: 'https://wtftowed.example',
  }));
  await new Promise((resolve) => paymentServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${paymentServer.address().port}/api/recovery-claims/CLM-0123456789/payment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'claimant@example.com' }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, 'https://checkout.stripe.com/recovery-test');
    assert.equal(checkoutArguments.mode, 'payment');
    assert.equal(checkoutArguments.line_items[0].price_data.unit_amount, 25000);
    assert.equal(checkoutArguments.metadata.payment_kind, 'recovery_payment');
  } finally {
    await new Promise((resolve) => paymentServer.close(resolve));
  }
});

test('public recovery claims require an active tracking number and ownership attestation', async () => {
  const towId = 'c1100000-0000-4000-8000-000000000001';
  const companyId = 'd1100000-0000-4000-8000-000000000001';
  let insertedClaim;
  const pool = {
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT t.id, t.company_id')) {
            return values[0] === 'WTF-0123456789AB'
              ? { rowCount: 1, rows: [{ id: towId, company_id: companyId }] }
              : { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO recovery_claims')) {
            insertedClaim = values;
            return {
              rowCount: 1,
              rows: [{
                id: 'e1100000-0000-4000-8000-000000000001',
                reference_number: values[0],
                status: 'submitted',
                created_at: new Date('2026-12-09T00:00:00Z'),
              }],
            };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
          throw new Error(`Unexpected SQL in recovery claim test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const claimServer = createServer(createApp({ pool, sessionSecret: 'w'.repeat(32) }));
  await new Promise((resolve) => claimServer.listen(0, '127.0.0.1', resolve));
  const claimUrl = `http://127.0.0.1:${claimServer.address().port}`;
  try {
    const noAttestation = await fetch(`${claimUrl}/api/recovery-claims`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trackingNumber: 'WTF-0123456789AB',
        fullName: 'Test Claimant',
        email: 'claimant@example.com',
        relationship: 'owner',
        ownershipAttestation: false,
      }),
    });
    assert.equal(noAttestation.status, 400);
    assert.equal(insertedClaim, undefined);

    const submitted = await fetch(`${claimUrl}/api/recovery-claims`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trackingNumber: 'WTF-0123456789AB',
        fullName: 'Test Claimant',
        email: 'claimant@example.com',
        phone: '803-555-0102',
        relationship: 'owner',
        ownershipAttestation: true,
        evidenceReference: 'Registration 123',
      }),
    });
    assert.equal(submitted.status, 201);
    const body = await submitted.json();
    assert.match(body.claim.referenceNumber, /^CLM-[A-F0-9]{10}$/);
    assert.equal(body.claim.status, 'submitted');
    assert.equal(insertedClaim[1], towId);
    assert.equal(insertedClaim[2], companyId);
  } finally {
    await new Promise((resolve) => claimServer.close(resolve));
  }
});

test('claimants can check only their own recovery status without vehicle details', async () => {
  const lookupQuery = {
    reference_number: 'CLM-0123456789',
    status: 'approved',
    created_at: new Date('2026-12-10T00:00:00Z'),
    reviewed_at: new Date('2026-12-11T00:00:00Z'),
    ownership_evidence_verified: true,
    balance_confirmed: true,
    release_authorized: true,
    release_balance_cents: 25000,
    release_status: 'ready_for_pickup',
    company_status: 'approved',
    payment_status: 'none',
  };
  let sqlText;
  const pool = {
    async query(sql, values) {
      sqlText = sql;
      assert.equal(values[0], 'CLM-0123456789');
      return values[1] === 'claimant@example.com' ? { rows: [lookupQuery] } : { rows: [] };
    },
  };
  const statusServer = createServer(createApp({
    pool,
    sessionSecret: 's'.repeat(32),
    stripe: {},
    stripeWebhookSecret: 'whsec_status',
    appBaseUrl: 'https://wtftowed.example',
  }));
  await new Promise((resolve) => statusServer.listen(0, '127.0.0.1', resolve));
  const statusUrl = `http://127.0.0.1:${statusServer.address().port}/api/recovery-claims/CLM-0123456789/status`;
  try {
    const response = await fetch(statusUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'Claimant@example.com' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.claim.status, 'approved');
    assert.equal(body.claim.paymentAvailable, true);
    assert.equal(body.claim.paymentStatus, 'none');
    assert.equal('release_balance_cents' in body.claim, false);
    assert.equal('tracking_number' in body.claim, false);
    assert.match(sqlText, /c\.claimant_email = \$2/);

    const mismatchedEmail = await fetch(statusUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'other@example.com' }),
    });
    assert.equal(mismatchedEmail.status, 404);
    assert.equal((await mismatchedEmail.json()).error, 'Recovery claim not found.');
  } finally {
    await new Promise((resolve) => statusServer.close(resolve));
  }
});

test('property incidents are company-scoped and law lookup is limited to authorized roles', async () => {
  const sessionSecret = 'x'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  let role = 'property_manager';
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: role === 'property_manager'
              ? 'd1100000-0000-4000-8000-000000000001'
              : 'd2100000-0000-4000-8000-000000000001',
            password_hash: await hashPassword('correct horse battery staple'),
            role,
            partner_access_approved: true,
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) return { rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: role === 'property_manager'
              ? 'd1100000-0000-4000-8000-000000000001'
              : 'd2100000-0000-4000-8000-000000000001',
            company_id: companyId,
            email: `${role}@example.com`,
            full_name: role,
            role,
            active: true,
            partner_access_approved: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      if (sql.includes('INSERT INTO property_tow_requests')) {
        assert.equal(values[0], companyId);
        return {
          rowCount: 1,
          rows: [{ id: 'e1100000-0000-4000-8000-000000000001', status: 'submitted', created_at: new Date() }],
        };
      }
      if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
      throw new Error(`Unexpected SQL in partner portal test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('INSERT INTO property_tow_requests')) {
            assert.equal(values[0], companyId);
            return {
              rowCount: 1,
              rows: [{ id: 'e1100000-0000-4000-8000-000000000001', status: 'submitted', created_at: new Date() }],
            };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
          throw new Error(`Unexpected transactional SQL in partner portal test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const partnerServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => partnerServer.listen(0, '127.0.0.1', resolve));
  const partnerUrl = `http://127.0.0.1:${partnerServer.address().port}`;
  try {
    const propertyLogin = await fetch(`${partnerUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'property_manager@example.com', password: 'correct horse battery staple' }),
    });
    const propertyCookie = propertyLogin.headers.get('set-cookie').split(';')[0];
    const incident = await fetch(`${partnerUrl}/api/property/incidents`, {
      method: 'POST',
      headers: { cookie: propertyCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        propertyName: 'Test Plaza',
        propertyAddress: '100 Test Way',
        licensePlate: 'TEST123',
        registrationState: 'SC',
        incidentDate: '2026-12-09',
        reason: 'Unauthorized parking',
      }),
    });
    assert.equal(incident.status, 201);
    assert.equal((await incident.json()).incident.status, 'submitted');

    role = 'law_enforcement';
    const lawLogin = await fetch(`${partnerUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'law_enforcement@example.com', password: 'correct horse battery staple' }),
    });
    const lawCookie = lawLogin.headers.get('set-cookie').split(';')[0];
    const unauthorizedLookup = await fetch(`${partnerUrl}/api/property/incidents`, {
      headers: { cookie: lawCookie },
    });
    assert.equal(unauthorizedLookup.status, 403);

    pool.query = async (sql, values = []) => {
      if (sql.includes('FROM tow_events t JOIN storage_facilities f')) {
        assert.equal(values[0], companyId);
        return {
          rows: [{
            tracking_number: 'WTF-0123456789AB',
            license_plate: 'TEST123',
            registration_state: 'SC',
            facility_address: '200 Facility Road',
          }],
        };
      }
      if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: 'd2100000-0000-4000-8000-000000000001',
            company_id: companyId,
            email: 'law_enforcement@example.com',
            full_name: 'Law Enforcement',
            role: 'law_enforcement',
            active: true,
            partner_access_approved: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      throw new Error(`Unexpected SQL in law lookup test: ${sql}`);
    };
    const lookup = await fetch(`${partnerUrl}/api/law-enforcement/lookup`, {
      method: 'POST',
      headers: { cookie: lawCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ licensePlate: 'TEST123', registrationState: 'SC' }),
    });
    assert.equal(lookup.status, 200);
  } finally {
    await new Promise((resolve) => partnerServer.close(resolve));
  }
});

test('partner accounts cannot sign in until an administrator approves access', async () => {
  const sessionSecret = 'r'.repeat(32);
  const userId = 'd3100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let sessionCreated = false;
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: userId,
            password_hash: passwordHash,
            role: 'law_enforcement',
            partner_access_approved: false,
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        sessionCreated = true;
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in partner approval test: ${sql}`);
    },
  };
  const partnerServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => partnerServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${partnerServer.address().port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'officer@example.com', password: 'correct horse battery staple' }),
    });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /awaiting administrator review/);
    assert.equal(sessionCreated, false);
  } finally {
    await new Promise((resolve) => partnerServer.close(resolve));
  }
});

test('administrator partner-access reviews are audited and revoke active sessions', async () => {
  const sessionSecret = 's'.repeat(32);
  const adminId = 'd4100000-0000-4000-8000-000000000001';
  const partnerId = 'd5100000-0000-4000-8000-000000000001';
  const companyId = 'c2100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  const auditEvents = [];
  let accessValues;
  let deletedSessions = 0;
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: adminId,
            password_hash: passwordHash,
            role: 'administrator',
            partner_access_approved: true,
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) return { rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: adminId,
            company_id: null,
            email: 'admin@example.com',
            full_name: 'Administrator',
            role: 'administrator',
            active: true,
            partner_access_approved: true,
            company_status: null,
            company_name: null,
          }],
        };
      }
      throw new Error(`Unexpected SQL in partner-access review test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rowCount: 0, rows: [] };
          if (sql.includes('UPDATE users SET partner_access_approved')) {
            accessValues = values;
            return {
              rowCount: 1,
              rows: [{
                id: partnerId,
                company_id: companyId,
                role: 'property_manager',
                partner_access_approved: values[0],
              }],
            };
          }
          if (sql.includes('DELETE FROM auth_sessions')) {
            deletedSessions += 1;
            assert.equal(values[0], partnerId);
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) {
            auditEvents.push({ sql, values });
            return { rowCount: 1, rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in partner-access review test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const adminServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${adminServer.address().port}`;
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const approval = await fetch(`${baseUrl}/api/admin/partner-access/${partnerId}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ approved: true, reviewNote: 'Agency credentials reviewed' }),
    });
    assert.equal(approval.status, 200);
    assert.equal((await approval.json()).partnerAccount.partner_access_approved, true);
    assert.equal(accessValues[0], true);
    assert.equal(deletedSessions, 1);
    assert.equal(auditEvents.length, 1);
    assert.match(auditEvents[0].sql, /partner_access\.reviewed/);
    assert.deepEqual(JSON.parse(auditEvents[0].values[3]), {
      role: 'property_manager',
      approved: true,
      reviewNote: 'Agency credentials reviewed',
    });
  } finally {
    await new Promise((resolve) => adminServer.close(resolve));
  }
});

test('company tow status changes atomically record previous and new statuses', async () => {
  const sessionSecret = 'd'.repeat(32);
  const companyId = 'c7100000-0000-4000-8000-000000000001';
  const ownerId = 'd8100000-0000-4000-8000-000000000001';
  const towId = 'e4100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  const activityInsertions = [];
  let currentStatus = 'awaiting_payment';
  let auditInsertions = 0;
  let releaseAuthorized = false;
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return {
          rows: [{
            id: ownerId,
            password_hash: passwordHash,
            role: 'company_owner',
            partner_access_approved: true,
            company_status: 'approved',
          }],
        };
      }
      if (sql.includes('INSERT INTO auth_sessions')) return { rows: [] };
      if (sql.includes('FROM auth_sessions s')) {
        return {
          rows: [{
            id: ownerId,
            company_id: companyId,
            email: 'owner@example.com',
            full_name: 'Tow Owner',
            role: 'company_owner',
            active: true,
            partner_access_approved: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        };
      }
      if (sql.includes('FROM tow_activity_events a')) {
        return {
          rows: [{
            event_type: 'status_changed',
            from_status: 'awaiting_payment',
            to_status: 'ready_for_pickup',
            actor_name: 'Tow Owner',
            created_at: '2026-12-15T12:00:00.000Z',
          }],
        };
      }
      throw new Error(`Unexpected SQL in tow timeline test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
          if (sql.includes('SELECT id, tracking_number, release_status')) {
            assert.deepEqual(values, [towId, companyId]);
            return { rows: [{ id: towId, tracking_number: 'WTF-0123456789AB', release_status: currentStatus }] };
          }
          if (sql.includes('UPDATE tow_events SET release_status')) {
            currentStatus = values[0];
            return {
              rows: [{ id: towId, tracking_number: 'WTF-0123456789AB', release_status: currentStatus }],
            };
          }
          if (sql.includes('FROM recovery_claims') && sql.includes('release_authorized = true')) {
            assert.deepEqual(values, [towId, companyId]);
            return { rowCount: releaseAuthorized ? 1 : 0, rows: releaseAuthorized ? [{ id: 'ea100000-0000-4000-8000-000000000001' }] : [] };
          }
          if (sql.includes('INSERT INTO tow_activity_events')) {
            activityInsertions.push(values);
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) {
            auditInsertions += 1;
            return { rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in tow timeline test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const ownerServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => ownerServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${ownerServer.address().port}`;
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const changed = await fetch(`${baseUrl}/api/company/inventory/${towId}/status`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ releaseStatus: 'ready_for_pickup' }),
    });
    assert.equal(changed.status, 200);
    assert.equal(currentStatus, 'ready_for_pickup');
    assert.equal(activityInsertions.length, 1);
    assert.deepEqual(activityInsertions[0], [towId, companyId, ownerId, 'awaiting_payment', 'ready_for_pickup']);
    assert.equal(auditInsertions, 1);

    const noChange = await fetch(`${baseUrl}/api/company/inventory/${towId}/status`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ releaseStatus: 'ready_for_pickup' }),
    });
    assert.equal(noChange.status, 200);
    assert.equal(activityInsertions.length, 1);
    assert.equal(auditInsertions, 1);

    const activity = await fetch(`${baseUrl}/api/company/inventory/${towId}/activity`, { headers: { cookie } });
    assert.equal(activity.status, 200);
    const body = await activity.json();
    assert.equal(body.events[0].actor_name, 'Tow Owner');

    const blockedRelease = await fetch(`${baseUrl}/api/company/inventory/${towId}/status`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ releaseStatus: 'released' }),
    });
    assert.equal(blockedRelease.status, 409);
    assert.match((await blockedRelease.json()).error, /Release requires an approved claim/);
    assert.equal(currentStatus, 'ready_for_pickup');
    assert.equal(activityInsertions.length, 1);

    releaseAuthorized = true;
    const released = await fetch(`${baseUrl}/api/company/inventory/${towId}/status`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ releaseStatus: 'released' }),
    });
    assert.equal(released.status, 200);
    assert.equal(currentStatus, 'released');
    assert.equal(activityInsertions.length, 2);
    assert.deepEqual(activityInsertions[1], [towId, companyId, ownerId, 'ready_for_pickup', 'released']);
    assert.equal(auditInsertions, 2);
  } finally {
    await new Promise((resolve) => ownerServer.close(resolve));
  }
});

test('possible duplicate tow submissions create a fraud review event without blocking the tow', async () => {
  const sessionSecret = 'y'.repeat(32);
  const companyId = 'c1100000-0000-4000-8000-000000000001';
  const ownerId = 'd1100000-0000-4000-8000-000000000001';
  const facilityId = 'e1100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedSessionHash;
  let fraudCreated = false;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: ownerId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return savedSessionHash === values[0] ? {
          rows: [{
            id: ownerId,
            company_id: companyId,
            email: 'owner@example.com',
            full_name: 'Owner',
            role: 'company_owner',
            active: true,
            company_status: 'approved',
            company_name: 'Operator',
          }],
        } : { rows: [] };
      }
      throw new Error(`Unexpected SQL in duplicate-tow test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT id FROM storage_facilities')) {
            return { rowCount: 1, rows: [{ id: facilityId }] };
          }
          if (sql.includes('FROM tow_events') && sql.includes('upper(license_plate)')) {
            return { rowCount: 1, rows: [{ id: 'e2100000-0000-4000-8000-000000000001', tracking_number: 'WTF-AAAAAAAAAAAA' }] };
          }
          if (sql.includes('INSERT INTO tow_events')) {
            return {
              rowCount: 1,
              rows: [{ id: 'e3100000-0000-4000-8000-000000000001', tracking_number: 'WTF-0123456789AB' }],
            };
          }
          if (sql.includes('INSERT INTO tow_activity_events')) {
            assert.deepEqual(values, [
              'e3100000-0000-4000-8000-000000000001',
              companyId,
              ownerId,
            ]);
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('FROM missing_vehicle_alerts')) return { rowCount: 0, rows: [] };
          if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
          if (sql.includes('INSERT INTO fraud_events')) {
            fraudCreated = true;
            assert.equal(values[0], companyId);
            assert.match(values[2], /WTF-AAAAAAAAAAAA/);
            return { rowCount: 1, rows: [] };
          }
          throw new Error(`Unexpected transactional SQL in duplicate-tow test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const towServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => towServer.listen(0, '127.0.0.1', resolve));
  const towUrl = `http://127.0.0.1:${towServer.address().port}`;
  try {
    const login = await fetch(`${towUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const submitted = await fetch(`${towUrl}/api/tows`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        facilityId,
        licensePlate: 'TEST123',
        registrationState: 'SC',
        make: 'Test',
        model: 'Vehicle',
        county: 'Richland',
        towDate: '2026-12-09',
        reason: 'Unauthorized parking',
        dailyRateCents: 2500,
      }),
    });
    assert.equal(submitted.status, 201);
    const body = await submitted.json();
    assert.equal(body.fraudReview, 'duplicate_possible');
    assert.equal(fraudCreated, true);
  } finally {
    await new Promise((resolve) => towServer.close(resolve));
  }
});

test('administrator reporting and CSV export use aggregate counts only', async () => {
  const sessionSecret = 'z'.repeat(32);
  const adminId = 'd3100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('correct horse battery staple');
  let savedSessionHash;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: adminId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return savedSessionHash === values[0] ? {
          rows: [{
            id: adminId,
            company_id: null,
            email: 'admin@example.com',
            full_name: 'Administrator',
            role: 'administrator',
            active: true,
            company_status: null,
            company_name: null,
          }],
        } : { rows: [] };
      }
      if (sql.includes('FROM companies GROUP BY status')) {
        return { rows: [{ status: 'approved', count: 3 }, { status: 'pending', count: 2 }] };
      }
      if (sql.includes('FROM tow_events') && sql.includes('last_30_days')) {
        return { rows: [{ total: 18, last_30_days: 7, released: 12 }] };
      }
      if (sql.includes('FROM recovery_claims GROUP BY status')) {
        return { rows: [{ status: 'submitted', count: 4 }] };
      }
      if (sql.includes('FROM property_tow_requests GROUP BY status')) {
        return { rows: [{ status: 'accepted', count: 5 }] };
      }
      if (sql.includes('FROM fraud_events GROUP BY status')) {
        return { rows: [{ status: 'open', count: 2 }] };
      }
      throw new Error(`Unexpected SQL in reporting test: ${sql}`);
    },
  };
  const reportServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => reportServer.listen(0, '127.0.0.1', resolve));
  const reportUrl = `http://127.0.0.1:${reportServer.address().port}`;
  try {
    const login = await fetch(`${reportUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse battery staple' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const reporting = await fetch(`${reportUrl}/api/admin/reporting`, { headers: { cookie } });
    assert.equal(reporting.status, 200);
    const body = await reporting.json();
    assert.equal(body.reporting.tows.total, 18);
    assert.equal(body.reporting.companiesByStatus[0].count, 3);
    assert.equal(body.reporting.claimsByStatus[0].status, 'submitted');

    const csv = await fetch(`${reportUrl}/api/admin/reporting.csv`, { headers: { cookie } });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    const csvBody = await csv.text();
    assert.match(csvBody, /"category","status","count"/);
    assert.match(csvBody, /"tows","total","18"/);
    assert.doesNotMatch(csvBody, /license_plate|vin|facility_address/i);
  } finally {
    await new Promise((resolve) => reportServer.close(resolve));
  }
});

test('password reset is privacy-preserving and rejects invalid reset tokens', async () => {
  const sessionSecret = 'q'.repeat(32);
  const pool = {
    async query(sql) {
      if (sql.includes('SELECT id, email FROM users')) return { rows: [] };
      throw new Error(`Unexpected SQL in reset test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('FROM password_reset_tokens r JOIN users u')) return { rowCount: 0, rows: [] };
          throw new Error(`Unexpected transactional SQL in reset test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const resetServer = createServer(createApp({ pool, sessionSecret, appBaseUrl: 'https://wtftowed.example' }));
  await new Promise((resolve) => resetServer.listen(0, '127.0.0.1', resolve));
  const resetUrl = `http://127.0.0.1:${resetServer.address().port}`;
  try {
    const request = await fetch(`${resetUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.com' }),
    });
    assert.equal(request.status, 200);
    assert.match((await request.json()).message, /If that account exists/i);

    const confirm = await fetch(`${resetUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'A'.repeat(43), password: 'a-new-password-123' }),
    });
    assert.equal(confirm.status, 400);
  } finally {
    await new Promise((resolve) => resetServer.close(resolve));
  }
});

test('authenticated password change rejects the wrong password and revokes other sessions', async () => {
  const sessionSecret = 'r'.repeat(32);
  const userId = 'd4100000-0000-4000-8000-000000000001';
  const passwordHash = await hashPassword('old-password-123');
  let savedSessionHash;
  let changedPasswordHash;
  let deletedOtherSession = false;
  let deleteAllSessions = false;
  const pool = {
    async query(sql, values = []) {
      if (sql.includes('SELECT u.id, u.password_hash')) {
        return { rows: [{ id: userId, password_hash: passwordHash }] };
      }
      if (sql.includes('INSERT INTO auth_sessions')) {
        savedSessionHash = values[0];
        return { rows: [] };
      }
      if (sql.includes('FROM auth_sessions s')) {
        return savedSessionHash === values[0] ? {
          rows: [{
            id: userId,
            company_id: null,
            email: 'admin@example.com',
            full_name: 'Administrator',
            role: 'administrator',
            active: true,
            company_status: null,
            company_name: null,
          }],
        } : { rows: [] };
      }
      throw new Error(`Unexpected SQL in password-change test: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
          if (sql.includes('SELECT password_hash FROM users')) {
            return { rowCount: 1, rows: [{ password_hash: changedPasswordHash ?? passwordHash }] };
          }
          if (sql.includes('UPDATE users SET password_hash')) {
            changedPasswordHash = values[0];
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes('DELETE FROM auth_sessions WHERE user_id = $1 AND token_hash')) {
            deletedOtherSession = true;
            return { rowCount: 2, rows: [] };
          }
          if (sql.includes('DELETE FROM auth_sessions WHERE user_id = $1')) {
            deleteAllSessions = true;
            return { rowCount: 3, rows: [] };
          }
          if (sql.includes('INSERT INTO audit_log')) return { rowCount: 1, rows: [] };
          throw new Error(`Unexpected transactional SQL in password-change test: ${sql}`);
        },
        release() {},
      };
    },
  };
  const passwordServer = createServer(createApp({ pool, sessionSecret }));
  await new Promise((resolve) => passwordServer.listen(0, '127.0.0.1', resolve));
  const passwordUrl = `http://127.0.0.1:${passwordServer.address().port}`;
  try {
    const login = await fetch(`${passwordUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'old-password-123' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const wrong = await fetch(`${passwordUrl}/api/auth/password/change`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'wrong-password', newPassword: 'new-password-123' }),
    });
    assert.equal(wrong.status, 400);
    assert.equal(changedPasswordHash, undefined);

    const changed = await fetch(`${passwordUrl}/api/auth/password/change`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'old-password-123', newPassword: 'new-password-123' }),
    });
    assert.equal(changed.status, 200);
    assert.equal(deletedOtherSession, true);
    assert.equal(deleteAllSessions, false);
    assert.match((await changed.json()).message, /Other active sessions were revoked/i);
  } finally {
    await new Promise((resolve) => passwordServer.close(resolve));
  }
});
