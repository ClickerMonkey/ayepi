/**
 * # `postgresQueue` — the `@ayepi/work` Queue
 *
 * A durable work log with visibility-timeout leasing, in one table shared by any number of named queues. An item is
 * visible when its `visible_at` has passed; leasing it moves `visible_at` to the lease deadline, so an item whose
 * lease lapsed is visible again and the next `pop` redelivers it, ahead of fresh items. `pop` picks rows with
 * `FOR UPDATE SKIP LOCKED` and leases them in the same statement, so concurrent workers (in any process) never lease
 * the same item and never wait on each other. Each lease counts one receive (`attempt`). `heartbeat`/`ack`/`fail`
 * are gated on the lease token, so a worker whose lease lapsed cannot touch an item another worker now holds. Pushes
 * with the same `dedupeKey` collapse while the first is in the queue (a unique index).
 *
 * @module
 */

import { z } from 'zod';
import type { PulledWork, Queue } from '@ayepi/work';
import { Int8, migrate, ms, NOW, resolveOptions, started, type PgPool, type PostgresOptions, type PostgresReady } from './db';

/** Options for {@link postgresQueue}. */
export interface PostgresQueueOptions extends PostgresOptions {
  /** Which queue in the shared table (default `'default'`); give a work type its own queue by name. */
  readonly name?: string;
}

/** A dead-lettered body. */
export interface PostgresDeadLetter {
  readonly body: string;
  readonly error: string;
  /** When it was dead-lettered (epoch ms). */
  readonly at: number;
}

/** A {@link Queue} plus its depth, its dead letters and the migration it waits for. */
export interface PostgresQueue extends Queue, PostgresReady {
  push(body: string, opts?: { readonly delay?: number; readonly dedupeKey?: string }): Promise<void>;
  pop(max: number, visibility: number): Promise<PulledWork[]>;
  heartbeat(pulled: PulledWork, visibility: number): Promise<void>;
  ack(pulled: PulledWork): Promise<void>;
  fail(pulled: PulledWork, delay?: number): Promise<void>;
  deadLetter(body: string, error: string): Promise<void>;
  /** Items in the queue, leased or not. */
  size(): Promise<number>;
  /** Dead-lettered bodies, oldest first (up to `limit`, default 100). */
  dead(limit?: number): Promise<PostgresDeadLetter[]>;
}

/** The lease handle `pop` hands out: the row id and the lease token. */
const Lease = z.object({ id: z.string(), token: z.string() });
const LeasedRow = z.object({ id: Int8, body: z.string(), attempt: z.number() });
const CountRow = z.object({ n: z.number() });
const DeadRow = z.object({ body: z.string(), error: z.string(), at: Int8 });
const DEAD_LIMIT = 100;

/**
 * Create a `@ayepi/work` {@link Queue} on `pool` (tables `<prefix>queue` and `<prefix>queue_dead`).
 *
 * @example
 * ```ts
 * const bulk = postgresQueue(pool, { name: 'bulk' })     // a separate queue for a noisy type
 * const ingest = defineWork('ingest', handler, { queue: bulk })
 * ```
 */
export function postgresQueue(pool: PgPool, opts: PostgresQueueOptions = {}): PostgresQueue {
  const { prefix, clock } = resolveOptions(opts);
  const name = opts.name ?? 'default';
  const t = `${prefix}queue`;
  const dt = `${prefix}queue_dead`;
  const ready = started(() => migrate(pool, prefix, 'queue', [[
    `CREATE TABLE IF NOT EXISTS ${t} (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL,
      visible_at bigint NOT NULL, lease_token text, attempt integer NOT NULL DEFAULT 0, dedupe_key text, created_at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${t}_leased ON ${t} (name, visible_at, id) WHERE lease_token IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${t}_ready ON ${t} (name, visible_at, id) WHERE lease_token IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${t}_dedupe ON ${t} (name, dedupe_key) WHERE dedupe_key IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${dt} (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL, error text NOT NULL, at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${dt}_name ON ${dt} (name, id)`,
  ]]));
  const insert = `INSERT INTO ${t} (name, body, visible_at, dedupe_key, created_at) VALUES ($2, $3, ${NOW} + $4::bigint, $5, ${NOW})
    ON CONFLICT (name, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`;
  /*
   * Lapsed leases first (redelivery), then visible unleased items (fresh or failed back), each oldest deadline first
   * from its own partial index; rows another worker has locked are skipped.
   */
  const lease = `WITH reclaim AS MATERIALIZED (
      SELECT id FROM ${t} WHERE name = $2 AND lease_token IS NOT NULL AND visible_at <= ${NOW}
      ORDER BY visible_at, id LIMIT $3 FOR UPDATE SKIP LOCKED),
    ready AS MATERIALIZED (
      SELECT id FROM ${t} WHERE name = $2 AND lease_token IS NULL AND visible_at <= ${NOW}
      ORDER BY visible_at, id LIMIT greatest($3 - (SELECT count(*) FROM reclaim), 0) FOR UPDATE SKIP LOCKED)
    UPDATE ${t} AS q SET lease_token = $4, visible_at = ${NOW} + $5::bigint, attempt = q.attempt + 1
    WHERE q.id = ANY(ARRAY(SELECT id FROM reclaim UNION ALL SELECT id FROM ready)) RETURNING q.id, q.body, q.attempt`;
  const extend = `UPDATE ${t} SET visible_at = ${NOW} + $2::bigint WHERE id = $3 AND lease_token = $4`;
  const remove = `DELETE FROM ${t} WHERE id = $1 AND lease_token = $2`;
  const release = `UPDATE ${t} SET lease_token = NULL, visible_at = ${NOW} + $2::bigint WHERE id = $3 AND lease_token = $4`;
  const bury = `INSERT INTO ${dt} (name, body, error, at) VALUES ($2, $3, $4, ${NOW})`;
  const count = `SELECT count(*)::integer AS n FROM ${t} WHERE name = $1`;
  const graveyard = `SELECT body, error, at FROM ${dt} WHERE name = $1 ORDER BY id LIMIT $2`;
  /** The lease of a handle this queue issued, or `null` for anything else. */
  const leaseOf = (pulled: PulledWork): z.infer<typeof Lease> | null => {
    const parsed = Lease.safeParse(pulled.handle);
    return parsed.success ? parsed.data : null;
  };

  return {
    ready,
    async push(body, o) {
      await ready;
      await pool.query(insert, [clock(), name, body, ms(o?.delay ?? 0), o?.dedupeKey || null]);
    },
    async pop(max, visibility) {
      await ready;
      const token = crypto.randomUUID();
      const { rows } = await pool.query(lease, [clock(), name, Math.max(0, Math.floor(max)), token, ms(visibility)]);
      const leased = rows.map((r) => LeasedRow.parse(r)).sort((a, b) => a.id - b.id); // RETURNING has no order; oldest first
      return leased.map((r) => ({ body: r.body, handle: { id: String(r.id), token }, attempt: r.attempt }));
    },
    async heartbeat(pulled, visibility) {
      const l = leaseOf(pulled);
      if (l) {
        await ready;
        await pool.query(extend, [clock(), ms(visibility), l.id, l.token]);
      }
    },
    async ack(pulled) {
      const l = leaseOf(pulled);
      if (l) {
        await ready;
        await pool.query(remove, [l.id, l.token]);
      }
    },
    async fail(pulled, delay) {
      const l = leaseOf(pulled);
      if (l) {
        await ready;
        await pool.query(release, [clock(), ms(delay ?? 0), l.id, l.token]); // the receive is spent: the next pop is attempt + 1
      }
    },
    async deadLetter(body, error) {
      await ready;
      await pool.query(bury, [clock(), name, body, error]);
    },
    async size() {
      await ready;
      return CountRow.parse((await pool.query(count, [name])).rows[0]).n;
    },
    async dead(limit = DEAD_LIMIT) {
      await ready;
      return (await pool.query(graveyard, [name, limit])).rows.map((r) => DeadRow.parse(r));
    },
  };
}
