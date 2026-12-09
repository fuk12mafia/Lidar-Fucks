import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVehicleSearchQuery,
  calculateStorageCharge,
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
} from '../src/domain.js';

test('normalizes plates and VINs for consistent matching', () => {
  assert.equal(normalizePlate(' ab-c 123 '), 'ABC123');
  assert.equal(normalizeVin('1hg cm82633a004352'), '1HGCM82633A004352');
});

test('supports all 50 states without adding non-state placeholders', () => {
  assert.equal(US_STATE_CODES.length, 50);
  assert.equal(new Set(US_STATE_CODES).size, 50);
  assert.ok(US_STATE_CODES.includes('SC'));
  assert.ok(!US_STATE_CODES.includes('DC'));
});

test('builds safe public search SQL without selecting plate, VIN, or address', () => {
  const query = buildVehicleSearchQuery({
    licensePlate: 'abc-123',
    registrationState: 'SC',
    make: 'Toyota',
    towDate: '2026-12-01',
  });

  assert.deepEqual(query.values, ['ABC123', 'SC', 'Toyota', '2026-12-01']);
  assert.match(query.sql, /\$4::date - INTERVAL '7 days'/);
  assert.match(query.sql, /\$4::date \+ INTERVAL '7 days'/);
  assert.doesNotMatch(query.sql, /\?/);
  const selectedFields = query.sql.slice(0, query.sql.indexOf('FROM tow_events'));
  assert.doesNotMatch(selectedFields, /license_plate|t\.vin|f\.address/i);
  assert.match(query.sql, /c\.status = 'approved'/);
  assert.match(query.sql, /t\.release_status <> 'released'/);
});

test('calculates whole-day storage estimates without negative charges', () => {
  assert.equal(calculateStorageCharge(1250, 0), 0);
  assert.equal(calculateStorageCharge(1250, 1.01), 2500);
  assert.equal(calculateStorageCharge(1250, -2), 0);
});

test('stores passwords as salted hashes and compares them safely', async () => {
  const password = 'correct horse battery staple 2026';
  const hash = await hashPassword(password);
  assert.notEqual(hash, password);
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword('incorrect password', hash), false);
  assert.equal(await verifyPassword(password, 'invalid-hash'), false);
});

test('creates opaque sessions and unique-format tow tracking identifiers', () => {
  const token = createSessionToken();
  assert.equal(token.length, 43);
  assert.notEqual(hashSessionToken(token, 'a'.repeat(32)), hashSessionToken(token, 'b'.repeat(32)));
  assert.match(makeTrackingNumber(), /^WTF-[A-F0-9]{12}$/);
  assert.match(makeClaimReference(), /^CLM-[A-F0-9]{10}$/);
  assert.equal(createPasswordResetToken().length, 43);
});
