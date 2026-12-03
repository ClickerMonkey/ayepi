import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { limiter, memoryStore, type RateLimitRule } from '@ayepi/rate';
import { postgresRateStore } from '../src/index';
import { fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const rule = (algorithm: RateLimitRule['algorithm'], extra: Partial<RateLimitRule> = {}): RateLimitRule => ({ limit: 3, window: 1000, algorithm, countRejected: false, ...extra });

describe('postgresRateStore', () => {
  it('decides every algorithm exactly as the memory store does', async () => {
    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      const pg = postgresRateStore(pool, { prefix: fresh() });
      const mem = memoryStore();
      const r = rule(algorithm);
      for (const [now, cost] of [[0, 1], [10, 1], [20, 2], [30, 1], [900, 1], [1100, 1], [1500, 0], [2600, 3], [2700, 1]] as const) {
        expect(await pg.consume('k', r, now, cost), `${algorithm} @${now}`).toEqual(await mem.consume('k', r, now, cost));
      }
    }
  });

  it('reset clears the counter, its sliding buckets and the token bucket', async () => {
    const s = postgresRateStore(pool, { prefix: fresh() });
    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      const r = rule(algorithm);
      for (let i = 0; i < 3; i++) {await s.consume('k', r, 100, 1);}
      expect((await s.consume('k', r, 100, 1)).allowed).toBe(false);
      await s.reset('k');
      expect((await s.consume('k', r, 100, 1)).allowed).toBe(true);
    }
  });

  it('sweeps rows no window can read every N hits, and drops idle buckets', async () => {
    const prefix = fresh();
    const s = postgresRateStore(pool, { prefix, sweepEvery: 2, idle: 50 });
    await s.consume('a', rule('fixed-window'), 0, 1);
    await s.consume('b', rule('token-bucket'), 0, 1);
    await s.consume('c', rule('fixed-window'), 5000, 1); // third hit; the sweep ran on the second
    await s.consume('d', rule('fixed-window'), 5000, 1); // fourth: sweeps at 5000
    const count = async (t: string): Promise<unknown> => (await pool.query(`SELECT count(*)::integer AS n FROM ${prefix}${t}`)).rows[0];
    expect(await count('rate_counter')).toEqual({ n: 2 });
    expect(await count('rate_bucket')).toEqual({ n: 0 });
  });

  it('serves a limiter and rolls a failed hit back', async () => {
    const s = postgresRateStore(pool, { prefix: fresh() });
    const l = limiter({ limit: 2, window: 60_000, store: s });
    expect((await l.check('u')).allowed).toBe(true);
    pool.fail(/INSERT INTO .*rate_counter/);
    await expect(l.check('u')).rejects.toThrow('injected');
    expect((await l.check('u')).remaining).toBe(0); // the failed hit wrote nothing
  });

  it('rejects when the migration failed', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}rate_counter (key text)`);
    const s = postgresRateStore(pool, { prefix });
    await expect(s.consume('k', rule('fixed-window'), 0, 1)).rejects.toThrow();
  });
});
