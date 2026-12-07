import 'dotenv/config';
import { hashPassword } from '../src/domain.js';
import pg from 'pg';

const { Pool } = pg;
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
const fullName = process.env.ADMIN_NAME?.trim() || 'WTF Towed Administrator';
if (!process.env.DATABASE_URL || !email || !password) {
  throw new Error('Set DATABASE_URL, ADMIN_EMAIL, and ADMIN_PASSWORD to create an administrator.');
}
if (password.length < 14) throw new Error('ADMIN_PASSWORD must contain at least 14 characters.');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const passwordHash = await hashPassword(password);
  await pool.query(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, 'administrator')`,
    [email, passwordHash, fullName],
  );
  console.log(`Created administrator account for ${email}.`);
} finally {
  await pool.end();
}
