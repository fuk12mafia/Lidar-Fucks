import { randomBytes, scrypt as scryptCallback, timingSafeEqual, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

export const US_STATE_CODES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY',
];

export function normalizePlate(value) {
  return value.trim().replace(/[\s-]/g, '').toUpperCase();
}

export function normalizeVin(value) {
  return value.trim().replace(/\s/g, '').toUpperCase();
}

export function makeTrackingNumber() {
  return `WTF-${randomBytes(6).toString('hex').toUpperCase()}`;
}

export function makeClaimReference() {
  return `CLM-${randomBytes(5).toString('hex').toUpperCase()}`;
}

export function hashSessionToken(token, secret) {
  return createHmac('sha256', secret).update(token).digest('hex');
}

export function createSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function createPasswordResetToken() {
  return randomBytes(32).toString('base64url');
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derivedKey = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${Buffer.from(derivedKey).toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const [algorithm, saltHex, keyHex] = storedHash.split('$');
  if (algorithm !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(saltHex) || !/^[a-f0-9]{128}$/i.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = Buffer.from(await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function calculateStorageCharge(rateCents, daysStored) {
  const days = Math.max(0, Math.ceil(daysStored));
  return rateCents * days;
}

export function buildVehicleSearchQuery(input) {
  const values = [];
  const filters = [];
  const addFilter = (sql, value) => {
    values.push(value);
    filters.push(sql.replace('?', `$${values.length}`));
  };
  if (input.licensePlate) addFilter('upper(t.license_plate) = upper(?)', normalizePlate(input.licensePlate));
  if (input.registrationState) addFilter('t.registration_state = ?', input.registrationState);
  if (input.vin) addFilter('upper(t.vin) = upper(?)', normalizeVin(input.vin));
  if (input.make) addFilter('t.make ILIKE ?', input.make);
  if (input.model) addFilter('t.model ILIKE ?', input.model);
  if (input.color) addFilter('t.vehicle_color ILIKE ?', input.color);
  if (input.county) addFilter('t.county_name ILIKE ?', input.county);
  if (input.towDate) {
    values.push(input.towDate);
    filters.push(`t.tow_date BETWEEN ($${values.length}::date - INTERVAL '7 days') AND ($${values.length}::date + INTERVAL '7 days')`);
  }
  const sql = `
    SELECT t.make, t.model, t.vehicle_color, t.county_name, t.registration_state,
           t.tow_date, t.release_status, t.tracking_number,
           c.legal_name AS company_name, c.phone AS company_phone,
           f.city AS facility_city, f.state_code AS facility_state,
           f.public_phone AS facility_phone
    FROM tow_events t
    JOIN companies c ON c.id = t.company_id AND c.status = 'approved'
    JOIN storage_facilities f ON f.id = t.facility_id AND f.company_id = t.company_id
    WHERE t.release_status <> 'released' AND ${filters.join(' AND ')}
    ORDER BY t.tow_date DESC LIMIT 5`;
  return { sql, values };
}
