/**
 * # `postgresStore` — the `@ayepi/work` Store
 *
 * A key/value table with per-key expiry. Reads never return an expired key (lazy expiry); expired rows are deleted
 * by a sweep every so many writes, or on demand. `setIfNotExists` (the claim every work lease and fire-once relies
 * on) and `increment` (the group counter) are single `INSERT … ON CONFLICT` statements, so exactly one of any number
 * of concurrent callers wins a claim and every increment counts, across every replica sharing the database.
 *
 * @module
 */

import { z } from 'zod';
import type { Store, StoreKeysOptions } from '@ayepi/work';
import { assertDeletePrefix, DEFAULT_LIST_LIMIT, prefixEnd } from '@ayepi/work';
import { every, migrate, ms, NOW, resolveOptions, started, type PgPool, type PgQueryable, type PostgresOptions, type PostgresReady } from './db';

/** Options for {@link postgresStore}. */
export interface PostgresStoreOptions extends PostgresOptions {
  /** Delete expired keys once every this many writes (default 1000). Reads never return an expired key. */
  readonly sweepEvery?: number;
  /** Observe a failed sweep (default: ignored). A sweep never fails the write that triggered it. */
  readonly onError?: (err: unknown) => void;
}

/** A {@link Store} with a sweep and the migration it waits for. */
export interface PostgresStore extends Store, PostgresReady {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** A page of the live keys starting with `prefix`, in byte order. */
  keys(prefix: string, options?: StoreKeysOptions): Promise<string[]>;
  /** Delete every key starting with `prefix` (not empty), expired ones included; pass a client to join its transaction. */
  deletePrefix(prefix: string, client?: PgQueryable): Promise<number>;
  setIfNotExists(key: string, value: string, ttl?: number): Promise<boolean>;
  /** Add `by` (a safe integer; anything else rejects with a `TypeError`) and return the new value. */
  increment(key: string, by: number, ttl?: number): Promise<number>;
  /** Delete every expired key now; resolves to how many were deleted. */
  sweep(): Promise<number>;
}

const SWEEP_EVERY = 1000;
const ValueRow = z.object({ value: z.string() });
const KeyRow = z.object({ key: z.string() });
/** The key range of a prefix, in byte order (which the `_key_bytes` index keeps). */
const RANGE = 'key COLLATE "C" >= $1 AND ($2::text IS NULL OR key COLLATE "C" < $2)';
const range = (prefix: string): [string, string | null] => [prefix, prefixEnd(prefix) ?? null];

/**
 * Create the `@ayepi/work` {@link Store} on `pool` (table `<prefix>kv`).
 *
 * @example
 * ```ts
 * const store = postgresStore(pool)
 * await store.setIfNotExists('lock:report', 'me', 30_000)   // true for exactly one caller
 * ```
 */
export function postgresStore(pool: PgPool, opts: PostgresStoreOptions = {}): PostgresStore {
  const { prefix, schema, clock, table } = resolveOptions(opts);
  const t = table('kv');
  const ready = started(() => migrate(pool, prefix, 'store', [[
    `CREATE TABLE IF NOT EXISTS ${t} (key text PRIMARY KEY, value text NOT NULL, expires_at bigint)`,
    `CREATE INDEX IF NOT EXISTS ${prefix}kv_expires ON ${t} (expires_at) WHERE expires_at IS NOT NULL`,
  ], [
    `CREATE INDEX IF NOT EXISTS ${prefix}kv_key_bytes ON ${t} (key COLLATE "C")`,
  ]], { schema, tables: { [t]: { key: 'text', value: 'text', expires_at: 'bigint' } } }));
  /* a ttl of NULL keeps the key until it is deleted (NOW + NULL is NULL) */
  const expires = `${NOW} + $4::bigint`;
  const live = (alias: string): string => `(${alias}.expires_at IS NULL OR ${alias}.expires_at > ${NOW})`;
  const read = `SELECT k.value FROM ${t} AS k WHERE k.key = $2 AND ${live('k')}`;
  const write = `INSERT INTO ${t} (key, value, expires_at) VALUES ($2, $3, ${expires})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`;
  const remove = `DELETE FROM ${t} WHERE key = $1`;
  /* insert, or take over an expired key; a concurrent claimant re-checks the WHERE after the winner commits */
  const claim = `INSERT INTO ${t} AS k (key, value, expires_at) VALUES ($2, $3, ${expires})
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at WHERE NOT ${live('k')}`;
  /* add to the live value (an expired key counts from 0); the ttl restarts on every increment */
  const add = `INSERT INTO ${t} AS k (key, value, expires_at) VALUES ($2, $3::bigint::text, ${expires})
    ON CONFLICT (key) DO UPDATE SET
      value = ((CASE WHEN ${live('k')} THEN k.value::bigint ELSE 0 END) + $3::bigint)::text,
      expires_at = excluded.expires_at
    RETURNING k.value`;
  const purge = `DELETE FROM ${t} WHERE expires_at <= ${NOW}`;
  const page = `SELECT k.key FROM ${t} AS k WHERE ${RANGE} AND ($3::text IS NULL OR k.key COLLATE "C" > $3)
    AND (k.expires_at IS NULL OR k.expires_at > coalesce($4::bigint, floor(extract(epoch from statement_timestamp()) * 1000)::bigint))
    ORDER BY k.key COLLATE "C" LIMIT $5`;
  const removeRange = `DELETE FROM ${t} WHERE ${RANGE}`;
  const sweep = async (): Promise<number> => Number((await pool.query(purge, [clock()])).rowCount);
  const maybeSweep = every(opts.sweepEvery ?? SWEEP_EVERY, sweep, opts.onError ?? (() => {}));
  /** No ttl (or 0) keeps the key; a fractional ttl rounds up to whole milliseconds. */
  const ttlOf = (ttl: number | undefined): number | null => (ttl ? ms(ttl) : null);

  return {
    ready,
    async get(key) {
      await ready;
      const row = ValueRow.safeParse((await pool.query(read, [clock(), key])).rows[0]);
      return row.success ? row.data.value : undefined;
    },
    async set(key, value, ttl) {
      await ready;
      await maybeSweep();
      await pool.query(write, [clock(), key, value, ttlOf(ttl)]);
    },
    async delete(key) {
      await ready;
      await pool.query(remove, [key]);
    },
    async keys(keyPrefix, o = {}) {
      await ready;
      const { rows } = await pool.query(page, [...range(keyPrefix), o.after ?? null, clock(), o.limit ?? DEFAULT_LIST_LIMIT]);
      return rows.map((r) => KeyRow.parse(r).key);
    },
    async deletePrefix(keyPrefix, client = pool) {
      assertDeletePrefix(keyPrefix);
      await ready;
      return Number((await client.query(removeRange, range(keyPrefix))).rowCount);
    },
    async setIfNotExists(key, value, ttl) {
      await ready;
      await maybeSweep();
      return (await pool.query(claim, [clock(), key, value, ttlOf(ttl)])).rowCount === 1;
    },
    async increment(key, by, ttl) {
      if (!Number.isSafeInteger(by)) {throw new TypeError(`postgresStore.increment: by must be a safe integer, got ${by}`);}
      await ready;
      await maybeSweep();
      return Number(ValueRow.parse((await pool.query(add, [clock(), key, by, ttlOf(ttl)])).rows[0]).value);
    },
    async sweep() {
      await ready;
      return sweep();
    },
  };
}
