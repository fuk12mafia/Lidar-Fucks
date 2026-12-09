export class PostgresRateLimitStore {
  constructor(pool, prefix) {
    if (!prefix) throw new Error('A rate-limit store prefix is required.');
    this.pool = pool;
    this.prefix = prefix;
    this.windowMs = null;
  }

  init({ windowMs }) {
    if (!Number.isInteger(windowMs) || windowMs < 1) {
      throw new Error('A positive rate-limit window is required.');
    }
    this.windowMs = windowMs;
  }

  async increment(key) {
    if (!this.windowMs) throw new Error('The rate-limit store has not been initialized.');
    const { rows } = await this.pool.query(
      `INSERT INTO search_rate_limits (rate_key, total_hits, expires_at)
       VALUES ($1, 1, now() + ($2 * INTERVAL '1 millisecond'))
       ON CONFLICT (rate_key) DO UPDATE SET
         total_hits = CASE WHEN search_rate_limits.expires_at <= now()
           THEN 1 ELSE search_rate_limits.total_hits + 1 END,
         expires_at = CASE WHEN search_rate_limits.expires_at <= now()
           THEN now() + ($2 * INTERVAL '1 millisecond')
           ELSE search_rate_limits.expires_at END
       RETURNING total_hits, expires_at`,
      [`${this.prefix}:${key}`, this.windowMs],
    );
    if (!rows[0]) throw new Error('The database did not return the rate-limit counter.');
    return {
      totalHits: Number(rows[0].total_hits),
      resetTime: new Date(rows[0].expires_at),
    };
  }

  async decrement(key) {
    await this.pool.query(
      `UPDATE search_rate_limits SET total_hits = GREATEST(total_hits - 1, 0)
       WHERE rate_key = $1 AND expires_at > now()`,
      [`${this.prefix}:${key}`],
    );
  }

  async resetKey(key) {
    await this.pool.query('DELETE FROM search_rate_limits WHERE rate_key = $1', [`${this.prefix}:${key}`]);
  }

  async get(key) {
    const { rows } = await this.pool.query(
      `SELECT total_hits, expires_at FROM search_rate_limits
       WHERE rate_key = $1 AND expires_at > now()`,
      [`${this.prefix}:${key}`],
    );
    if (!rows[0]) return undefined;
    return {
      totalHits: Number(rows[0].total_hits),
      resetTime: new Date(rows[0].expires_at),
    };
  }
}
