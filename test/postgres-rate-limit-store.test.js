import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresRateLimitStore } from '../src/postgres-rate-limit-store.js';

test('separate store instances share a PostgreSQL-backed counter and namespace', async () => {
  const rows = new Map();
  const statements = [];
  const pool = {
    async query(sql, values = []) {
      statements.push(sql);
      const [key, windowMs] = values;
      if (sql.includes('INSERT INTO search_rate_limits')) {
        const current = rows.get(key);
        const expired = current && current.expiresAt <= Date.now();
        const next = {
          totalHits: current && !expired ? current.totalHits + 1 : 1,
          expiresAt: current && !expired ? current.expiresAt : Date.now() + windowMs,
        };
        rows.set(key, next);
        return {
          rows: [{ total_hits: next.totalHits, expires_at: new Date(next.expiresAt) }],
        };
      }
      if (sql.includes('FROM search_rate_limits')) {
        const current = rows.get(key);
        return {
          rows: current && current.expiresAt > Date.now()
            ? [{ total_hits: current.totalHits, expires_at: new Date(current.expiresAt) }]
            : [],
        };
      }
      throw new Error(`Unexpected SQL in rate-limit store test: ${sql}`);
    },
  };
  const firstInstance = new PostgresRateLimitStore(pool, 'public-search');
  const secondInstance = new PostgresRateLimitStore(pool, 'public-search');
  firstInstance.init({ windowMs: 900000 });
  secondInstance.init({ windowMs: 900000 });

  assert.equal((await firstInstance.increment('192.0.2.1')).totalHits, 1);
  assert.equal((await secondInstance.increment('192.0.2.1')).totalHits, 2);
  assert.equal((await firstInstance.get('192.0.2.1')).totalHits, 2);

  const isolatedStore = new PostgresRateLimitStore(pool, 'login');
  isolatedStore.init({ windowMs: 900000 });
  assert.equal((await isolatedStore.increment('192.0.2.1')).totalHits, 1);
  assert.ok(statements.every((sql) => sql.includes('search_rate_limits')));
});

test('rate-limit store requires initialization and a positive window', async () => {
  const store = new PostgresRateLimitStore({ query: async () => ({ rows: [] }) }, 'search');
  await assert.rejects(() => store.increment('192.0.2.1'), /not been initialized/);
  assert.throws(() => store.init({ windowMs: 0 }), /positive rate-limit window/);
});
