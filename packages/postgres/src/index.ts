/**
 * # @ayepi/postgres
 *
 * Postgres backends for ayepi, on a pool you create (a node-postgres `Pool`): the `@ayepi/work` ports
 * ({@link postgresQueue}, {@link postgresStore}, {@link postgresPubSub}, or all three as {@link postgresBackend}).
 * The `@ayepi/rate` store is at `@ayepi/postgres/rate`. The application's own tables and every ayepi port can share
 * one database; any number of replicas may use it at once.
 *
 * ```ts
 * import pg from 'pg'
 * import { createWork } from '@ayepi/work'
 * import { postgresBackend } from '@ayepi/postgres'
 *
 * const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
 * const backend = postgresBackend(pool)
 * await backend.ready
 * const work = createWork({ work: [run] as const, ...backend })
 * ```
 *
 * @module
 */

import type { Backend } from '@ayepi/work';
import type { PgPool, PostgresOptions, PostgresReady } from './db';
import { postgresQueue, type PostgresQueue, type PostgresQueueOptions } from './queue';
import { postgresStore, type PostgresStore, type PostgresStoreOptions } from './store';
import { postgresPubSub, type PostgresPubSub, type PostgresPubSubOptions } from './pubsub';

export { DEFAULT_PREFIX, migrate, PostgresTableError, Prefix, Schema, transaction } from './db';
export type { MigrateOptions, PgClient, PgNotification, PgPool, PgQueryable, PgResult, PostgresOptions, PostgresReady, TableColumns } from './db';
export type { PgListenClient } from './listener';
export { postgresQueue } from './queue';
export type { PostgresQueue, PostgresQueueOptions, PostgresDeadLetter, PostgresDeadPage } from './queue';
export { postgresStore } from './store';
export type { PostgresStore, PostgresStoreOptions } from './store';
export { postgresPubSub } from './pubsub';
export type { PostgresPubSub, PostgresPubSubOptions } from './pubsub';

/** Options for {@link postgresBackend}: the shared prefix, schema and clock, and per-port options. */
export interface PostgresBackendOptions extends PostgresOptions {
  readonly queue?: Omit<PostgresQueueOptions, keyof PostgresOptions>;
  readonly store?: Omit<PostgresStoreOptions, keyof PostgresOptions>;
  readonly pubsub?: Omit<PostgresPubSubOptions, keyof PostgresOptions>;
}

/** The three `@ayepi/work` ports on one pool. */
export interface PostgresBackend extends Backend, PostgresReady {
  readonly queue: PostgresQueue;
  readonly store: PostgresStore;
  readonly pubsub: PostgresPubSub;
}

/** Create the `@ayepi/work` queue, store and pub/sub on `pool` — spread it into `createWork`. */
export function postgresBackend(pool: PgPool, opts: PostgresBackendOptions = {}): PostgresBackend {
  const shared: PostgresOptions = { prefix: opts.prefix, schema: opts.schema, now: opts.now };
  const queue = postgresQueue(pool, { ...shared, ...opts.queue });
  const store = postgresStore(pool, { ...shared, ...opts.store });
  const pubsub = postgresPubSub(pool, { ...shared, ...opts.pubsub });
  const ready = Promise.all([queue.ready, store.ready, pubsub.ready]).then(() => {});
  ready.catch(() => {});
  return { queue, store, pubsub, ready };
}
