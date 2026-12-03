/**
 * # The pool port
 *
 * Every store in this package takes a {@link PgPool}: the small surface of a node-postgres `Pool` it needs. A `pg`
 * `Pool` satisfies it as is, so the application creates the pool once (its own connection string, size, TLS and
 * `error` handler) and every ayepi port shares it. Each store migrates its tables on construction under a validated
 * name prefix, serialized across processes by an advisory lock; {@link PostgresReady.ready} settles when that is done,
 * and every operation waits for it.
 *
 * @module
 */

import { z } from 'zod';

/** The result of a query: the rows, and how many rows a write touched. */
export interface PgResult {
  readonly rows: readonly unknown[];
  readonly rowCount: number | null;
}

/** Something that runs a parameterized query: a pool, or one checked-out client. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<PgResult>;
}

/** A `NOTIFY` delivered to a listening client. */
export interface PgNotification {
  readonly channel: string;
  readonly payload?: string;
}

/** A client checked out of the pool (a `pg` `PoolClient`). */
export interface PgClient extends PgQueryable {
  /** Return the client to the pool; `true` (or an error) closes its connection instead. */
  release(destroy?: boolean | Error): void;
  on(event: 'notification', listener: (message: PgNotification) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}

/** The Postgres pool surface the stores drive. A `pg` `Pool` is one. */
export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
}

/** Options every store shares. */
export interface PostgresOptions {
  /**
   * Prefix of every table this store creates (default `'ayepi_'`): letters, digits and `_`, not starting with a digit,
   * at most 40 characters (index names add a suffix and Postgres names stop at 63).
   */
  readonly prefix?: string;
  /** Clock (epoch ms). Default: the database server's clock, so every replica agrees on lease and expiry deadlines. */
  readonly now?: () => number;
}

/** A store that migrates its tables on construction. */
export interface PostgresReady {
  /** Settles once this store's tables exist (rejects if the migration failed); every operation waits for it. */
  readonly ready: Promise<void>;
}

/** The default table-name prefix. */
export const DEFAULT_PREFIX = 'ayepi_';

/** A table-name prefix: it is spliced into SQL, so only identifier characters are allowed. */
export const Prefix = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a table prefix is letters, digits and _, not starting with a digit')
  .max(40, 'a table prefix is at most 40 characters');

/**
 * The statement's time in epoch ms: `$1` when the store has a clock, otherwise the server's `statement_timestamp()`
 * (one value for the whole statement). Every statement that reads the time takes the clock as `$1`.
 */
export const NOW = '(coalesce($1::bigint, floor(extract(epoch from statement_timestamp()) * 1000)::bigint))';

/** Resolve the shared options: a validated, lower-cased prefix and the `$1` clock argument. */
export function resolveOptions(opts: PostgresOptions): { readonly prefix: string; readonly clock: () => number | null } {
  const now = opts.now;
  /* unquoted identifiers fold to lower case; folding here keeps catalog lookups and channel names exact */
  return { prefix: Prefix.parse(opts.prefix ?? DEFAULT_PREFIX).toLowerCase(), clock: now ? () => now() : () => null };
}

/** A bigint/integer column as pg (a string) or another driver (a number or bigint) returns it. */
export const Int8 = z.union([z.string(), z.number(), z.bigint()]).transform((v) => Number(v));

/**
 * Run `fn` in a transaction on one client checked out of `pool`. On success the client is returned to the pool; on
 * failure its connection is closed, which also rolls the transaction back.
 */
export async function transaction<T>(pool: PgPool, fn: (client: PgClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    client.release();
    return out;
  } catch (err) {
    client.release(true);
    throw err;
  }
}

/** Take a transaction-scoped advisory lock named `name` (64-bit hash): concurrent holders of the same name queue. */
export const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const VersionRow = z.object({ version: z.number() });

/**
 * Bring `component`'s tables under `prefix` to the latest version: run each step (a list of statements) the
 * database has not run yet, in one transaction, holding an advisory lock so concurrent replicas migrate once.
 * The applied version is kept in `<prefix>migrations`.
 */
export async function migrate(pool: PgPool, prefix: string, component: string, steps: readonly (readonly string[])[]): Promise<void> {
  const table = `${prefix}migrations`;
  await transaction(pool, async (c) => {
    await c.query(LOCK, [`ayepi:migrate:${prefix}`]);
    await c.query(`CREATE TABLE IF NOT EXISTS ${table} (component text PRIMARY KEY, version integer NOT NULL)`);
    const found = VersionRow.safeParse((await c.query(`SELECT version FROM ${table} WHERE component = $1`, [component])).rows[0]);
    const from = found.success ? found.data.version : 0;
    for (const step of steps.slice(from)) {
      for (const sql of step) {await c.query(sql);}
    }
    await c.query(`INSERT INTO ${table} (component, version) VALUES ($1, $2)
      ON CONFLICT (component) DO UPDATE SET version = excluded.version`, [component, Math.max(from, steps.length)]);
  });
}

/** Start `fn` once and hand back its promise, marked handled so a failure surfaces only where it is awaited. */
export function started(fn: () => Promise<void>): Promise<void> {
  const p = fn();
  p.catch(() => {});
  return p;
}

/**
 * Calls `fn` once every `count` calls (amortized housekeeping such as a sweep). A failure goes to `onError` and never
 * fails the operation that triggered it.
 */
export function every(count: number, fn: () => Promise<unknown>, onError: (err: unknown) => void): () => Promise<void> {
  let n = 0;
  return async () => {
    if (++n % count !== 0) {return;}
    try {
      await fn();
    } catch (err) {
      onError(err);
    }
  };
}

/** A duration in whole milliseconds for a `bigint` column: fractions (a jittered backoff) round up, negatives to 0. */
export const ms = (duration: number): number => Math.max(0, Math.ceil(duration));
