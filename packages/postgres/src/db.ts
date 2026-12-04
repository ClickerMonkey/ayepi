/**
 * # The pool port
 *
 * Every store in this package takes a {@link PgPool}: the small surface of a node-postgres `Pool` it needs. A `pg`
 * `Pool` satisfies it as is, so the application creates the pool once (its own connection string, size, TLS and
 * `error` handler) and every ayepi port shares it. Each store migrates its tables on construction under a validated
 * name prefix (in the connection's current schema, or in `schema`), serialized across processes by an advisory lock,
 * and checks that the tables it found have the columns it uses; {@link PostgresReady.ready} settles when that is
 * done, and every operation waits for it.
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
  /**
   * The schema holding the store's tables and its migrations table (created when missing): the same characters as a
   * prefix, at most 63, folded to lower case. Default: unqualified names, so the connection's `current_schema()`.
   */
  readonly schema?: string;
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

/** A schema name: spliced into SQL like a prefix. */
export const Schema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a schema name is letters, digits and _, not starting with a digit')
  .max(63, 'a schema name is at most 63 characters');

/**
 * The statement's time in epoch ms: `$1` when the store has a clock, otherwise the server's `statement_timestamp()`
 * (one value for the whole statement). Every statement that reads the time takes the clock as `$1`.
 */
export const NOW = '(coalesce($1::bigint, floor(extract(epoch from statement_timestamp()) * 1000)::bigint))';

/** The shared options, resolved. */
export interface ResolvedOptions {
  readonly prefix: string;
  readonly schema: string | undefined;
  /** The `$1` clock argument. */
  readonly clock: () => number | null;
  /** A table (or channel) under the prefix, as SQL names it: qualified when there is a schema. */
  table(suffix: string): string;
  /** What lock and channel names are derived from: the prefix, with the schema when there is one. */
  readonly scope: string;
}

/** Resolve the shared options: a validated, lower-cased prefix and schema, and the clock. */
export function resolveOptions(opts: PostgresOptions): ResolvedOptions {
  const now = opts.now;
  /* unquoted identifiers fold to lower case; folding here keeps catalog lookups and channel names exact */
  const prefix = Prefix.parse(opts.prefix ?? DEFAULT_PREFIX).toLowerCase();
  const schema = opts.schema === undefined ? undefined : Schema.parse(opts.schema).toLowerCase();
  return {
    prefix,
    schema,
    clock: now ? () => now() : () => null,
    table: (suffix) => qualify(schema, prefix + suffix),
    scope: schema === undefined ? prefix : `${schema}.${prefix}`,
  };
}

/** A table name as SQL writes it: quoted-schema qualified when there is one. */
const qualify = (schema: string | undefined, table: string): string => (schema === undefined ? table : `"${schema}".${table}`);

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
const ColumnRow = z.object({ name: z.string(), type: z.string(), required: z.boolean() });
const MissingRow = z.object({ missing: z.boolean() });

/** A table's columns and their types, as `format_type` spells them (`bigint`, `text[]`, `double precision`). */
export type TableColumns = Readonly<Record<string, string>>;

/** Options for {@link migrate}. */
export interface MigrateOptions {
  /** The schema of the migrations table, created when missing. The steps name their tables themselves. */
  readonly schema?: string;
  /** The tables the component owns (named as SQL names them) and the columns it uses, checked after migrating. */
  readonly tables?: Readonly<Record<string, TableColumns>>;
}

/*
 * The columns of the table a name resolves to (no rows when there is none); `required` marks one an insert must give
 * a value: NOT NULL with neither a default nor an identity.
 */
const COLUMNS = `SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type,
    (a.attnotnull AND NOT a.atthasdef AND a.attidentity = '') AS required
  FROM pg_attribute AS a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`;

/** The tables whose columns are not the ones expected, described; `null` when every existing one fits. */
async function mismatches(q: PgQueryable, tables: Readonly<Record<string, TableColumns>>): Promise<string | null> {
  const wrong: string[] = [];
  for (const [table, expected] of Object.entries(tables)) {
    const found = (await q.query(COLUMNS, [table])).rows.map((r) => ColumnRow.parse(r));
    if (!found.length) {continue;} // not there: the steps create it, or their own failure explains why not
    const have = new Map(found.map((c) => [c.name, c]));
    const problems = Object.entries(expected).flatMap(([column, type]) => {
      const c = have.get(column);
      if (!c) {return [`column "${column}" is missing`];}
      return c.type === type ? [] : [`column "${column}" is ${c.type}, expected ${type}`];
    });
    problems.push(...found.filter((c) => c.required && !(c.name in expected)).map((c) => `column "${c.name}" is NOT NULL without a default and is never written`));
    if (problems.length) {wrong.push(`table ${table}: ${problems.join('; ')}`);}
  }
  if (!wrong.length) {return null;}
  return `@ayepi/postgres found tables it cannot use (${wrong.join(' | ')}). Something else created them under this prefix: `
    + 'choose another prefix or schema, or alter or drop them.';
}

/** A table under the prefix does not have the shape the store uses. */
export class PostgresTableError extends Error {
  override readonly name = 'PostgresTableError';
}

/**
 * Bring `component`'s tables under `prefix` to the latest version: run each step (a list of statements) the
 * database has not run yet, in one transaction, holding an advisory lock so concurrent replicas migrate once.
 * The applied version is kept in `<prefix>migrations`. With `tables`, rejects with a {@link PostgresTableError}
 * (recording nothing) when one of them does not have the expected columns.
 */
export async function migrate(pool: PgPool, prefix: string, component: string, steps: readonly (readonly string[])[], options: MigrateOptions = {}): Promise<void> {
  const { schema } = options;
  const table = qualify(schema, `${prefix}migrations`);
  const tables: Readonly<Record<string, TableColumns>> = { [table]: { component: 'text', version: 'integer' }, ...options.tables };
  const lock = `ayepi:migrate:${schema === undefined ? '' : `${schema}.`}${prefix}`;
  let fresh = false;
  try {
    await transaction(pool, async (c) => {
      await c.query(LOCK, [lock]);
      if (schema !== undefined) {
        /* only create what is missing: CREATE SCHEMA needs a privilege that using one does not */
        await c.query(LOCK, [`ayepi:schema:${schema}`]);
        const { missing } = MissingRow.parse((await c.query('SELECT to_regnamespace($1) IS NULL AS missing', [`"${schema}"`])).rows[0]);
        if (missing) {await c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);}
      }
      await c.query(`CREATE TABLE IF NOT EXISTS ${table} (component text PRIMARY KEY, version integer NOT NULL)`);
      const found = VersionRow.safeParse((await c.query(`SELECT version FROM ${table} WHERE component = $1`, [component])).rows[0]);
      const from = found.success ? found.data.version : 0;
      fresh = from === 0;
      for (const step of steps.slice(from)) {
        for (const sql of step) {await c.query(sql);}
      }
      const wrong = await mismatches(c, tables);
      if (wrong) {throw new PostgresTableError(wrong);}
      await c.query(`INSERT INTO ${table} (component, version) VALUES ($1, $2)
        ON CONFLICT (component) DO UPDATE SET version = excluded.version`, [component, Math.max(from, steps.length)]);
    });
  } catch (err) {
    /* a first migration that fails on a table already there (an index on a column it lacks) gets the clearer error */
    if (fresh && !(err instanceof PostgresTableError)) {
      const wrong = await mismatches(pool, tables).catch(() => null);
      if (wrong) {throw new PostgresTableError(wrong, { cause: err });}
    }
    throw err;
  }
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
