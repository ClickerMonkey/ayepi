/**
 * # The database port
 *
 * Every store in this package takes a {@link SqliteDatabase}: the small synchronous surface of a SQLite connection
 * it needs. A `better-sqlite3` `Database` satisfies it as is, so the application opens the file once (with its own
 * pragmas) and every ayepi port shares it. Tables are created on construction (`CREATE … IF NOT EXISTS`) under a
 * validated name prefix, and a table already there must have the columns the store uses.
 *
 * @module
 */

import { z } from 'zod';

/**
 * A value bound to a statement parameter. There is no `null`: the stores write an absent value as a SQL `NULL`
 * literal (a statement of its own), which keeps the port satisfiable by better-sqlite3's statement types.
 */
export type SqlValue = string | number | bigint;

/** A prepared statement: run it, or read one row or all rows. */
export interface SqliteStatement {
  run(...params: SqlValue[]): { readonly changes: number };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

/** The SQLite connection surface the stores drive. A `better-sqlite3` `Database` is one. */
export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): unknown;
  /** Whether a transaction is open (better-sqlite3 reports it); nested work then uses a savepoint. */
  readonly inTransaction?: boolean;
}

/** Options every store shares. */
export interface SqliteOptions {
  /** Prefix of every table this store creates (default `'ayepi_'`): letters, digits and `_`, not starting with a digit. */
  readonly prefix?: string;
  /** Clock (default `Date.now`). */
  readonly now?: () => number;
}

/** The default table-name prefix. */
export const DEFAULT_PREFIX = 'ayepi_';

/** A table-name prefix: it is spliced into SQL, so only identifier characters are allowed. */
export const Prefix = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a table prefix is letters, digits and _, not starting with a digit');

/** Resolve the shared options: a validated prefix and a clock. */
export function resolveOptions(opts: SqliteOptions): { readonly prefix: string; readonly now: () => number } {
  return { prefix: Prefix.parse(opts.prefix ?? DEFAULT_PREFIX), now: opts.now ?? Date.now };
}

/** Run `fn` atomically and with the write lock held: `BEGIN IMMEDIATE`, or a savepoint inside an open transaction. */
export function atomic<T>(db: SqliteDatabase, fn: () => T): T {
  const nested = db.inTransaction === true;
  db.exec(nested ? 'SAVEPOINT ayepi_atomic' : 'BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec(nested ? 'RELEASE ayepi_atomic' : 'COMMIT');
    return out;
  } catch (err) {
    db.exec(nested ? 'ROLLBACK TO ayepi_atomic; RELEASE ayepi_atomic' : 'ROLLBACK');
    throw err;
  }
}

/** A table's columns and their declared types. */
export type TableColumns = Readonly<Record<string, string>>;

/** A table under the prefix does not have the shape the store uses. */
export class SqliteTableError extends Error {
  override readonly name = 'SqliteTableError';
}

const ColumnRow = z.object({ name: z.string(), type: z.string(), required: z.number() });

/**
 * Create a store's tables atomically: run `create` (its `CREATE TABLE IF NOT EXISTS` statements), then check that
 * each of `tables` has the expected columns, throwing a {@link SqliteTableError} (and leaving the database as it
 * was) when one something else created does not.
 */
export function createTables(db: SqliteDatabase, create: () => void, tables: Readonly<Record<string, TableColumns>>): void {
  atomic(db, () => {
    create();
    /* `required`: an insert must give it a value (a primary key column fills itself or is always written) */
    const columns = db.prepare('SELECT name, upper(type) AS type, ("notnull" = 1 AND dflt_value IS NULL AND pk = 0) AS required FROM pragma_table_info(?)');
    const wrong = Object.entries(tables).flatMap(([table, expected]) => {
      const found = columns.all(table).map((r) => ColumnRow.parse(r));
      const have = new Map(found.map((c) => [c.name, c]));
      const problems = Object.entries(expected).flatMap(([column, type]) => {
        const c = have.get(column);
        if (!c) {return [`column "${column}" is missing`];}
        return c.type === type ? [] : [`column "${column}" is ${c.type || 'untyped'}, expected ${type}`];
      });
      problems.push(...found.filter((c) => c.required && !(c.name in expected)).map((c) => `column "${c.name}" is NOT NULL without a default and is never written`));
      return problems.length ? [`table ${table}: ${problems.join('; ')}`] : [];
    });
    if (wrong.length) {
      throw new SqliteTableError(`@ayepi/sqlite found tables it cannot use (${wrong.join(' | ')}). Something else created them under this prefix: choose another prefix, or alter or drop them.`);
    }
  });
}

/** Calls a function once every `every` calls (amortized cleanup). */
export function every(count: number, fn: () => void): () => void {
  let n = 0;
  return () => {
    if (++n % count === 0) {fn();}
  };
}
