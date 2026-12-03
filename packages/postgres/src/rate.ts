/**
 * # `postgresRateStore` — an `@ayepi/rate` store
 *
 * Runs `@ayepi/rate`'s own algorithms ({@link applyHit}) on rows instead of Maps. A hit first runs the algorithm on
 * empty cells to learn which rows it reads (they depend only on the key, rule and time), then, in one transaction
 * holding an advisory lock on the key, loads those rows, runs the algorithm on them and writes back what changed. So
 * every algorithm and weighted cost behaves exactly as in the in-memory store while the limit is shared by every
 * replica, and concurrent hits on one key queue instead of racing.
 *
 * @module
 */

import { z } from 'zod';
import { applyHit, type RateBucket, type RateCells, type RateCounter, type RateLimitResult, type RateLimitStore } from '@ayepi/rate';
import { every, Int8, LOCK, migrate, resolveOptions, started, transaction, type PgPool, type PostgresOptions, type PostgresReady } from './db';

/** Options for {@link postgresRateStore}. */
export interface PostgresRateStoreOptions extends Omit<PostgresOptions, 'now'> {
  /** Delete rows no window can read any more once every this many hits (default 1000). */
  readonly sweepEvery?: number;
  /** Drop a token bucket idle this long (ms, default 10 minutes); it would have refilled anyway. */
  readonly idle?: number;
}

/** A {@link RateLimitStore} plus the migration it waits for. */
export interface PostgresRateStore extends RateLimitStore, PostgresReady {
  consume(...args: Parameters<RateLimitStore['consume']>): Promise<RateLimitResult>;
  reset(key: string): Promise<void>;
}

const SWEEP_EVERY = 1000;
const IDLE = 10 * 60 * 1000;
const CounterRow = z.object({ key: z.string(), count: z.number(), reset: Int8 });
const BucketRow = z.object({ key: z.string(), tokens: z.number(), ts: Int8 });

/** Cells that only record which keys an algorithm reads. */
const probe = <V>(keys: Set<string>): RateCells<V> => ({ get: (k) => void keys.add(k), set: () => {} });

/** Cells over rows loaded up front: reads see earlier writes, and the writes are collected. */
function cells<V>(loaded: ReadonlyMap<string, V>): RateCells<V> & { readonly dirty: Map<string, V> } {
  const dirty = new Map<string, V>();
  return { dirty, get: (k) => dirty.get(k) ?? loaded.get(k), set: (k, v) => void dirty.set(k, v) };
}

/**
 * Create an `@ayepi/rate` {@link RateLimitStore} on `pool` (tables `<prefix>rate_counter` and `<prefix>rate_bucket`).
 *
 * @example
 * ```ts
 * const spend = limiter({ limit: 5_000_000, window: 86_400_000, store: postgresRateStore(pool) })
 * ```
 */
export function postgresRateStore(pool: PgPool, opts: PostgresRateStoreOptions = {}): PostgresRateStore {
  const { prefix } = resolveOptions(opts);
  const idle = opts.idle ?? IDLE;
  const ct = `${prefix}rate_counter`;
  const bt = `${prefix}rate_bucket`;
  const ready = started(() => migrate(pool, prefix, 'rate', [[
    `CREATE TABLE IF NOT EXISTS ${ct} (key text PRIMARY KEY, count double precision NOT NULL, reset bigint NOT NULL, expires_at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${ct}_expires ON ${ct} (expires_at)`,
    `CREATE TABLE IF NOT EXISTS ${bt} (key text PRIMARY KEY, tokens double precision NOT NULL, ts bigint NOT NULL, expires_at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${bt}_expires ON ${bt} (expires_at)`,
  ]]));
  const readCounters = `SELECT key, count, reset FROM ${ct} WHERE key = ANY($1::text[])`;
  const writeCounter = `INSERT INTO ${ct} (key, count, reset, expires_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (key) DO UPDATE SET count = excluded.count, reset = excluded.reset, expires_at = excluded.expires_at`;
  const readBuckets = `SELECT key, tokens, ts FROM ${bt} WHERE key = ANY($1::text[])`;
  const writeBucket = `INSERT INTO ${bt} (key, tokens, ts, expires_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (key) DO UPDATE SET tokens = excluded.tokens, ts = excluded.ts, expires_at = excluded.expires_at`;
  /* a key's own counter, and every sliding-window bucket of it (`<key>|<windowStart>`) */
  const dropCounters = `DELETE FROM ${ct} WHERE key = $1 OR left(key, length($1) + 1) = $1 || '|'`;
  const dropBucket = `DELETE FROM ${bt} WHERE key = $1`;
  const lockName = (key: string): string => `ayepi:rate:${prefix}:${key}`;
  let clock = 0;
  const sweep = every(opts.sweepEvery ?? SWEEP_EVERY, async () => {
    await pool.query(`DELETE FROM ${ct} WHERE expires_at <= $1`, [clock]);
    await pool.query(`DELETE FROM ${bt} WHERE expires_at <= $1`, [clock]);
  });

  return {
    ready,
    async consume(key, rule, now, cost) {
      await ready;
      clock = now;
      const want = { counters: new Set<string>(), buckets: new Set<string>() };
      applyHit({ counters: probe(want.counters), buckets: probe(want.buckets) }, key, rule, now, cost);
      const result = await transaction(pool, async (c) => {
        await c.query(LOCK, [lockName(key)]);
        const counters = cells(new Map((want.counters.size ? (await c.query(readCounters, [[...want.counters]])).rows : [])
          .map((r) => CounterRow.parse(r)).map((r): [string, RateCounter] => [r.key, { count: r.count, reset: r.reset }])));
        const buckets = cells(new Map((want.buckets.size ? (await c.query(readBuckets, [[...want.buckets]])).rows : [])
          .map((r) => BucketRow.parse(r)).map((r): [string, RateBucket] => [r.key, { tokens: r.tokens, ts: r.ts }])));
        const out = applyHit({ counters, buckets }, key, rule, now, cost);
        /* a window's counter stays readable for one more window: the next sliding window weighs it */
        for (const [k, v] of counters.dirty) {await c.query(writeCounter, [k, v.count, v.reset, v.reset + rule.window]);}
        for (const [k, v] of buckets.dirty) {await c.query(writeBucket, [k, v.tokens, v.ts, v.ts + idle]);}
        return out;
      });
      await sweep();
      return result;
    },
    async reset(key) {
      await ready;
      await transaction(pool, async (c) => {
        await c.query(LOCK, [lockName(key)]);
        await c.query(dropCounters, [key]);
        await c.query(dropBucket, [key]);
      });
    },
  };
}
