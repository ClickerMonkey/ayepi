/**
 * # `postgresQueue` — the `@ayepi/work` Queue
 *
 * A durable work log with visibility-timeout leasing, in one table shared by any number of named queues. An item is
 * visible when its `visible_at` has passed; leasing it moves `visible_at` to the lease deadline, so an item whose
 * lease lapsed is visible again and the next `pop` redelivers it, ahead of fresh items. Higher priority leases
 * first. Items carry tags (from `push` and `classify`) by which they can be held, counted, listed and removed. `pop` picks rows with
 * `FOR UPDATE SKIP LOCKED` and leases them in the same statement, so concurrent workers (in any process) never lease
 * the same item and never wait on each other. Each lease counts one receive (`attempt`). `heartbeat`/`ack`/`fail`
 * are gated on the lease token, so a worker whose lease lapsed cannot touch an item another worker now holds. Pushes
 * with the same `dedupeKey` collapse while the first is in the queue (a unique index).
 *
 * @module
 */

import { z } from 'zod';
import type { PulledWork, PushOptions, Queue, QueueClassifier, QueueFilter, QueueHold, QueuedItem, QueueHolds, QueueListOptions, QueueQueries, QueueRemoveFilter } from '@ayepi/work';
import { assertRemoveFilter, DEFAULT_LIST_LIMIT, mergeTags, queuePriority } from '@ayepi/work';
import { Int8, migrate, ms, NOW, resolveOptions, started, type PgPool, type PostgresOptions, type PostgresReady } from './db';

/** Options for {@link postgresQueue}. */
export interface PostgresQueueOptions extends PostgresOptions {
  /** Which queue in the shared table (default `'default'`); give a work type its own queue by name. */
  readonly name?: string;
  /** Lease higher `PushOptions.priority` first (default true); false records no priority, so leasing is oldest first. */
  readonly priority?: boolean;
  /** Derive tags from each body at `push`, added to `PushOptions.tags`. A throw fails the push. */
  readonly classify?: QueueClassifier;
}

/** A dead-lettered body. */
export interface PostgresDeadLetter {
  readonly body: string;
  readonly error: string;
  /** When it was dead-lettered (epoch ms). */
  readonly at: number;
}

/** A {@link Queue} with holds and queries by tag, plus its depth, its dead letters and the migration it waits for. */
export interface PostgresQueue extends Queue, QueueHolds, QueueQueries, PostgresReady {
  push(body: string, opts?: PushOptions): Promise<void>;
  pop(max: number, visibility: number): Promise<PulledWork[]>;
  heartbeat(pulled: PulledWork, visibility: number): Promise<void>;
  ack(pulled: PulledWork): Promise<void>;
  fail(pulled: PulledWork, delay?: number): Promise<void>;
  deadLetter(body: string, error: string): Promise<void>;
  /** Items in the queue, leased or not. */
  size(): Promise<number>;
  /** Dead-lettered bodies, oldest first (up to `limit`, default 100). */
  dead(limit?: number): Promise<PostgresDeadLetter[]>;
  hold(tag: string, info?: unknown): Promise<void>;
  release(tag: string): Promise<void>;
  holds(): Promise<QueueHold[]>;
  count(filter?: QueueFilter): Promise<number>;
  countBy(prefix: string): Promise<Record<string, number>>;
  list(options?: QueueListOptions): Promise<QueuedItem[]>;
  remove(filter: QueueRemoveFilter): Promise<string[]>;
  /**
   * Run `classify` on up to `batch` (default 500) items that have no tags recorded (pushed without a classifier or
   * tags) and store the result. Resolves to how many it classified: call until 0. Without `classify`, 0.
   */
  reclassify(batch?: number): Promise<number>;
}

/** The lease handle `pop` hands out: the row id and the lease token. */
const Lease = z.object({ id: z.string(), token: z.string() });
const LeasedRow = z.object({ id: Int8, body: z.string(), attempt: z.number(), priority: z.number() });
const CountRow = z.object({ n: z.number() });
const DeadRow = z.object({ body: z.string(), error: z.string(), at: Int8 });
const DEAD_LIMIT = 100;
const RECLASSIFY_BATCH = 500;
const HoldRow = z.object({ tag: z.string(), info: z.string().nullable(), at: Int8 });
const TagCountRow = z.object({ tag: z.string(), n: z.number() });
const ItemRow = z.object({
  id: Int8,
  tags: z.array(z.string()).nullable(),
  priority: z.number(),
  attempt: z.number(),
  leased: z.boolean(),
  visible_at: Int8,
  body: z.string().optional(),
});
const RemovedRow = z.object({ id: Int8, body: z.string() });
const BodyRow = z.object({ id: Int8, body: z.string() });
/** A page cursor: an id this queue handed out. */
const Cursor = z.string().regex(/^\d+$/, 'a list cursor is an item id');

/** The statement's `$1`-clock test for a live lease. */
const LIVE = `(lease_token IS NOT NULL AND visible_at > ${NOW})`;

/** Bind parameters for a statement assembled from optional conditions. `$1` is always the clock. */
function params(clock: number | null): { values: unknown[]; bind(value: unknown): string } {
  const values: unknown[] = [clock];
  return { values, bind: (value) => `$${values.push(value)}` };
}

/** The `WHERE` conditions of a filter, only those it asks for (so a tag condition can use the tag index). */
function where(f: QueueFilter, name: string, bind: (value: unknown) => string): string {
  const parts = [`name = ${bind(name)}`, `${NOW} IS NOT NULL`];
  if (f.tags?.length) {parts.push(`tags @> ${bind(f.tags)}::text[]`);}
  if (f.anyTag) {parts.push(`tags && ${bind(f.anyTag)}::text[]`);}
  if (f.leased !== undefined) {parts.push(f.leased ? LIVE : `NOT ${LIVE}`);}
  if (f.visible !== undefined) {
    const visible = `(visible_at <= ${NOW})`; // a live lease's deadline is ahead, so it is never visible
    parts.push(f.visible ? visible : `NOT ${visible}`);
  }
  return parts.join(' AND ');
}

/**
 * Create a `@ayepi/work` {@link Queue} on `pool` (tables `<prefix>queue`, `<prefix>queue_hold` and `<prefix>queue_dead`).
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
  const ht = `${prefix}queue_hold`;
  const prioritized = opts.priority !== false;
  const classify = opts.classify;
  const ready = started(() => migrate(pool, prefix, 'queue', [[
    `CREATE TABLE IF NOT EXISTS ${t} (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL,
      visible_at bigint NOT NULL, lease_token text, attempt integer NOT NULL DEFAULT 0, dedupe_key text, created_at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${t}_leased ON ${t} (name, visible_at, id) WHERE lease_token IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${t}_ready ON ${t} (name, visible_at, id) WHERE lease_token IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${t}_dedupe ON ${t} (name, dedupe_key) WHERE dedupe_key IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${dt} (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL, error text NOT NULL, at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${dt}_name ON ${dt} (name, id)`,
  ], [
    `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS priority double precision NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS tags text[]`,
    `DROP INDEX IF EXISTS ${t}_leased`,
    `DROP INDEX IF EXISTS ${t}_ready`,
    `CREATE INDEX IF NOT EXISTS ${t}_leased_p ON ${t} (name, priority DESC, visible_at, id) WHERE lease_token IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${t}_ready_p ON ${t} (name, priority DESC, visible_at, id) WHERE lease_token IS NULL`,
    `CREATE INDEX IF NOT EXISTS ${t}_tags ON ${t} USING gin (tags)`,
    `CREATE TABLE IF NOT EXISTS ${ht} (name text NOT NULL, tag text NOT NULL, info text, created_at bigint NOT NULL, PRIMARY KEY (name, tag))`,
  ]]));
  /* `tags` is NULL for an item nothing classified: no tags given and no classifier (see `reclassify`) */
  const insert = `INSERT INTO ${t} (name, body, visible_at, dedupe_key, created_at, priority, tags)
    VALUES ($2, $3, ${NOW} + $4::bigint, $5, ${NOW}, $6::double precision, $7::text[])
    ON CONFLICT (name, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`;
  /* an item with no tags overlaps nothing; with no holds the aggregate is NULL, so nothing is held */
  const free = `NOT coalesce(tags && (SELECT array_agg(h.tag) FROM ${ht} AS h WHERE h.name = $2), false)`;
  /*
   * Lapsed leases first (redelivery), then visible unleased items (fresh or failed back), each highest priority then
   * oldest deadline first from its own partial index; held items and rows another worker has locked are skipped.
   */
  const lease = `WITH reclaim AS MATERIALIZED (
      SELECT id FROM ${t} WHERE name = $2 AND lease_token IS NOT NULL AND visible_at <= ${NOW} AND ${free}
      ORDER BY priority DESC, visible_at, id LIMIT $3 FOR UPDATE SKIP LOCKED),
    ready AS MATERIALIZED (
      SELECT id FROM ${t} WHERE name = $2 AND lease_token IS NULL AND visible_at <= ${NOW} AND ${free}
      ORDER BY priority DESC, visible_at, id LIMIT greatest($3 - (SELECT count(*) FROM reclaim), 0) FOR UPDATE SKIP LOCKED)
    UPDATE ${t} AS q SET lease_token = $4, visible_at = ${NOW} + $5::bigint, attempt = q.attempt + 1
    WHERE q.id = ANY(ARRAY(SELECT id FROM reclaim UNION ALL SELECT id FROM ready)) RETURNING q.id, q.body, q.attempt, q.priority, q.visible_at`;
  const extend = `UPDATE ${t} SET visible_at = ${NOW} + $2::bigint WHERE id = $3 AND lease_token = $4`;
  const drop = `DELETE FROM ${t} WHERE id = $1 AND lease_token = $2`;
  const putBack = `UPDATE ${t} SET lease_token = NULL, visible_at = ${NOW} + $2::bigint WHERE id = $3 AND lease_token = $4`;
  const bury = `INSERT INTO ${dt} (name, body, error, at) VALUES ($2, $3, $4, ${NOW})`;
  const depth = `SELECT count(*)::integer AS n FROM ${t} WHERE name = $1`;
  const holdTag = `INSERT INTO ${ht} (name, tag, info, created_at) VALUES ($2, $3, $4, ${NOW})
    ON CONFLICT (name, tag) DO UPDATE SET info = excluded.info`;
  const releaseTag = `DELETE FROM ${ht} WHERE name = $1 AND tag = $2`;
  const held = `SELECT tag, info, created_at AS at FROM ${ht} WHERE name = $1 ORDER BY tag COLLATE "C"`;
  const tagCounts = `SELECT u.tag, count(*)::integer AS n FROM ${t} AS q, unnest(q.tags) AS u(tag)
    WHERE q.name = $1 AND starts_with(u.tag, $2) GROUP BY u.tag`;
  const unclassified = `SELECT id, body FROM ${t} WHERE name = $1 AND tags IS NULL ORDER BY id LIMIT $2`;
  const classified = `UPDATE ${t} SET tags = $2::text[] WHERE id = $1 AND tags IS NULL`;
  const graveyard = `SELECT body, error, at FROM ${dt} WHERE name = $1 ORDER BY id LIMIT $2`;
  /** The lease of a handle this queue issued, or `null` for anything else. */
  const leaseOf = (pulled: PulledWork): z.infer<typeof Lease> | null => {
    const parsed = Lease.safeParse(pulled.handle);
    return parsed.success ? parsed.data : null;
  };

  return {
    ready,
    async push(body, o) {
      const tags = classify || o?.tags?.length ? mergeTags(o?.tags, classify?.(body)) : null;
      const priority = prioritized ? queuePriority(o?.priority) : 0;
      await ready;
      await pool.query(insert, [clock(), name, body, ms(o?.delay ?? 0), o?.dedupeKey || null, priority, tags]);
    },
    async pop(max, visibility) {
      await ready;
      const token = crypto.randomUUID();
      const { rows } = await pool.query(lease, [clock(), name, Math.max(0, Math.floor(max)), token, ms(visibility)]);
      const leased = rows.map((r) => LeasedRow.parse(r)).sort((a, b) => b.priority - a.priority || a.id - b.id); // RETURNING has no order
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
        await pool.query(drop, [l.id, l.token]);
      }
    },
    async fail(pulled, delay) {
      const l = leaseOf(pulled);
      if (l) {
        await ready;
        await pool.query(putBack, [clock(), ms(delay ?? 0), l.id, l.token]); // the receive is spent: the next pop is attempt + 1
      }
    },
    async deadLetter(body, error) {
      await ready;
      await pool.query(bury, [clock(), name, body, error]);
    },
    async size() {
      await ready;
      return CountRow.parse((await pool.query(depth, [name])).rows[0]).n;
    },
    async hold(tag, info) {
      await ready;
      await pool.query(holdTag, [clock(), name, tag, info === undefined ? null : JSON.stringify(info)]);
    },
    async release(tag) {
      await ready;
      await pool.query(releaseTag, [name, tag]);
    },
    async holds() {
      await ready;
      return (await pool.query(held, [name])).rows.map((r) => {
        const h = HoldRow.parse(r);
        const info: unknown = h.info === null ? undefined : JSON.parse(h.info);
        return { tag: h.tag, ...(info === undefined ? {} : { info }), createdAt: h.at };
      });
    },
    async count(filter = {}) {
      await ready;
      const p = params(clock());
      const sql = `SELECT count(*)::integer AS n FROM ${t} WHERE ${where(filter, name, p.bind)}`;
      return CountRow.parse((await pool.query(sql, p.values)).rows[0]).n;
    },
    async countBy(tagPrefix) {
      await ready;
      const rows = (await pool.query(tagCounts, [name, tagPrefix])).rows.map((r) => TagCountRow.parse(r));
      return Object.fromEntries(rows.map((r) => [r.tag, r.n]));
    },
    async list(o = {}) {
      const after = o.after === undefined ? undefined : Cursor.parse(o.after);
      await ready;
      const p = params(clock());
      const conditions = where(o, name, p.bind) + (after === undefined ? '' : ` AND id > ${p.bind(after)}::bigint`);
      const sql = `SELECT id, tags, priority, attempt, ${LIVE} AS leased, visible_at${o.bodies ? ', body' : ''}
        FROM ${t} WHERE ${conditions} ORDER BY id LIMIT ${p.bind(o.limit ?? DEFAULT_LIST_LIMIT)}`;
      return (await pool.query(sql, p.values)).rows.map((r) => {
        const i = ItemRow.parse(r);
        return {
          id: String(i.id),
          tags: i.tags ?? [],
          priority: i.priority,
          attempt: i.attempt,
          leased: i.leased,
          visibleAt: i.visible_at,
          ...(i.body === undefined ? {} : { body: i.body }),
        };
      });
    },
    async remove(filter) {
      assertRemoveFilter(filter);
      await ready;
      const p = params(clock());
      const conditions = where({ tags: filter.tags, anyTag: filter.anyTag, leased: false }, name, p.bind);
      /* rows a worker (or another remover) has locked are skipped, so removal never waits */
      const sql = `WITH gone AS MATERIALIZED (
          SELECT id FROM ${t} WHERE ${conditions} ORDER BY id LIMIT ${p.bind(filter.limit ?? null)}::bigint FOR UPDATE SKIP LOCKED)
        DELETE FROM ${t} WHERE id = ANY(ARRAY(SELECT id FROM gone)) RETURNING id, body`;
      const rows = (await pool.query(sql, p.values)).rows.map((r) => RemovedRow.parse(r));
      return rows.sort((a, b) => a.id - b.id).map((r) => r.body);
    },
    async reclassify(batch = RECLASSIFY_BATCH) {
      if (!classify) {return 0;}
      await ready;
      const rows = (await pool.query(unclassified, [name, batch])).rows.map((r) => BodyRow.parse(r));
      for (const r of rows) {await pool.query(classified, [r.id, mergeTags(classify(r.body))]);}
      return rows.length;
    },
    async dead(limit = DEAD_LIMIT) {
      await ready;
      return (await pool.query(graveyard, [name, limit])).rows.map((r) => DeadRow.parse(r));
    },
  };
}
