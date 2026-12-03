import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { limiter, memoryStore, type RateLimitRule } from '@ayepi/rate';
import { postgresRateStore } from '../src/rate';
import * as main from '../src/index';
import { fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const rule = (algorithm: RateLimitRule['algorithm'], extra: Partial<RateLimitRule> = {}): RateLimitRule => ({ limit: 3, window: 1000, algorithm, countRejected: false, ...extra });

describe('postgresRateStore', () => {
  it('lives at the ./rate entry, so the main entry never loads @ayepi/rate', async () => {
    expect('postgresRateStore' in main).toBe(false);
    const { readFile } = await import('node:fs/promises');
    const index = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
    const reachable = ['index', 'db', 'queue', 'store', 'pubsub'];
    for (const f of reachable) {
      const src = await readFile(new URL(`../src/${f}.ts`, import.meta.url), 'utf8');
      expect(src, f).not.toMatch(/from '@ayepi\/rate'/);
      expect(src, f).not.toMatch(/from '\.\/rate'/);
    }
    expect(index).not.toContain('postgresRateStore }');
  });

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

  it('decides like the memory store while both sweep on almost every hit', async () => {
    for (const algorithm of ['fixed-window', 'sliding-window', 'token-bucket'] as const) {
      const r: RateLimitRule = { limit: 4, window: algorithm === 'token-bucket' ? 86_400_000 : 100, algorithm };
      const pg = postgresRateStore(pool, { prefix: fresh(), sweepEvery: 2, idle: 30 });
      const mem = memoryStore({ sweepEvery: 2, idleMs: 30 });
      let now = 1_000;
      for (let i = 0; i < 60; i++) {
        now += [7, 40, 95, 130][i % 4]!; // crosses window boundaries and the idle time
        const key = i % 3 === 0 ? 'a' : 'b';
        expect(await pg.consume(key, r, now, 1), `${algorithm} #${i}`).toEqual(await mem.consume(key, r, now, 1));
      }
    }
  });

  it('a drained token bucket is not reset to full by the idle drop', async () => {
    const s = postgresRateStore(pool, { prefix: fresh(), sweepEvery: 1, idle: 50 });
    const daily: RateLimitRule = { limit: 10, window: 86_400_000, algorithm: 'token-bucket' };
    expect((await s.consume('b', daily, 0, 10)).allowed).toBe(true);
    await s.consume('x', daily, 100, 1); // sweeps at 100
    expect((await s.consume('b', daily, 200, 1)).allowed).toBe(false);
  });

  it('locks on the base key, so a key spelled like a window row queues with its base key', async () => {
    const prefix = fresh();
    const s = postgresRateStore(pool, { prefix });
    const from = pool.queries.length;
    await s.consume('x', rule('sliding-window'), 0, 1);
    await s.consume('x|0', rule('fixed-window'), 0, 1);
    await s.reset('x|0');
    const locks = pool.queries.slice(from).filter((q) => q.text.includes('pg_advisory_xact_lock') && !String(q.values?.[0]).includes('migrate'));
    expect(locks.map((q) => q.values)).toEqual([[`ayepi:rate:${prefix}:x`], [`ayepi:rate:${prefix}:x`], [`ayepi:rate:${prefix}:x`]]);
  });

  it('a failed sweep is reported and the hit stands', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const s = postgresRateStore(pool, { prefix, sweepEvery: 1, onError: (e) => errors.push(e) });
    pool.fail(new RegExp(`DELETE FROM ${prefix}rate_counter WHERE expires_at`));
    expect((await s.consume('k', rule('fixed-window'), 0, 3)).allowed).toBe(true);
    expect(errors).toHaveLength(1);
    expect((await s.consume('k', rule('fixed-window'), 0, 1)).allowed).toBe(false); // the first hit was kept
    const quiet = postgresRateStore(pool, { prefix, sweepEvery: 1 });
    pool.fail(new RegExp(`DELETE FROM ${prefix}rate_counter WHERE expires_at`));
    await quiet.consume('q', rule('fixed-window'), 0, 1); // the default onError ignores it
  });

  it('rejects when the migration failed', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}rate_counter (key text)`);
    const s = postgresRateStore(pool, { prefix });
    await expect(s.consume('k', rule('fixed-window'), 0, 1)).rejects.toThrow();
  });
});
