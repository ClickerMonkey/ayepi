/**
 * # `sqliteQueue` — the `@ayepi/work` Queue
 *
 * A durable work log with visibility-timeout leasing, in one table shared by any number of named queues. `pop`
 * reclaims expired leases (a dead worker's items are redelivered, `attempt + 1`) and then leases visible items in
 * one `UPDATE … RETURNING`, so two workers can never lease the same item. `heartbeat`/`ack`/`fail` are gated on the
 * lease token, so a worker whose lease lapsed cannot touch an item another worker now holds. Pushes with the same
 * `dedupeKey` collapse while the first is still in the queue (a unique index).
 * Higher priority leases first. Items carry tags (from `push` and `classify`) by which they can be held, counted,
 * listed and removed.
 *
 * The operations are synchronous statements on the connection, so a transaction the application opens around them
 * (`db.transaction(…)`) covers them along with its own writes.
 *
 * @module
 */

import { z } from 'zod';
import { assertRemoveFilter, DEFAULT_LIST_LIMIT, listCursor, mergeTags, parseListCursor, queuePriority } from '@ayepi/work';
import type { PulledWork, PushOptions, Queue, QueueClassifier, QueueFilter, QueueHold, QueuedItem, QueueHolds, QueueListOptions, QueueOrder, QueueQueries, QueueRemoveFilter, QueueUpdate, RemovedItem } from '@ayepi/work';
import { atomic, createTables, resolveOptions, type SqliteDatabase, type SqliteOptions, type SqliteStatement, type SqlValue } from './db';

/** Options for {@link sqliteQueue}. */
export interface SqliteQueueOptions extends SqliteOptions {
  /** Which queue in the shared table (default `'default'`); give a work type its own queue by name. */
  readonly name?: string;
  /** Lease higher `PushOptions.priority` first (default true); false records no priority, so leasing is oldest first. */
  readonly priority?: boolean;
  /** Derive tags from each body at `push`, added to `PushOptions.tags`. A throw fails the push. */
  readonly classify?: QueueClassifier;
}

/** A dead-lettered body. */
export interface SqliteDeadLetter {
  /** The dead letter's id; ids ascend in the order buried. */
  readonly id: string;
  readonly body: string;
  readonly error: string;
  /** When it was dead-lettered (epoch ms). */
  readonly at: number;
}

/** A page of dead letters. */
export interface SqliteDeadPage {
  /** Page size (default 100). */
  readonly limit?: number;
  /** Continue after the dead letter with this id (the last one of the previous page). */
  readonly after?: string;
}

/** A {@link Queue} with holds and queries by tag, whose operations are synchronous, plus a look at its dead letters. */
export interface SqliteQueue extends Queue, QueueHolds, QueueQueries {
  push(body: string, opts?: PushOptions): void;
  pop(max: number, visibility: number): PulledWork[];
  heartbeat(pulled: PulledWork, visibility: number): void;
  ack(pulled: PulledWork): void;
  fail(pulled: PulledWork, delay?: number): void;
  deadLetter(body: string, error: string): void;
  /** Items in the queue, leased or not. */
  size(): number;
  /** Dead-lettered bodies, oldest first: a page, or just up to a number of them. */
  dead(page?: number | SqliteDeadPage): SqliteDeadLetter[];
  /** How many bodies are dead-lettered. */
  deadCount(): number;
  hold(tag: string, info?: unknown): void;
  release(tag: string): void;
  holds(): QueueHold[];
  count(filter?: QueueFilter): number;
  countBy(prefix: string): Record<string, number>;
  list(options?: QueueListOptions): QueuedItem[];
  update(id: string, changes: QueueUpdate): boolean;
  remove(filter: QueueRemoveFilter): RemovedItem[];
  /**
   * Run `classify` on up to `batch` (default 500) items that have no tags recorded (pushed without a classifier or
   * tags) and store the result. Returns how many it classified: call until 0. Without `classify`, 0.
   */
  reclassify(batch?: number): number;
}

/** The lease handle `pop` hands out: the row and the lease token. */
const Lease = z.object({ id: z.number(), token: z.string() });
const LeasedRow = z.object({ id: z.number(), body: z.string(), attempt: z.number(), priority: z.number() });
/** A JSON array of tags as a column stores it. */
const Tags = z.string().transform((json) => z.array(z.string()).parse(JSON.parse(json)));
const HoldRow = z.object({ tag: z.string(), info: z.string(), at: z.number() });
const TagCountRow = z.object({ tag: z.string(), n: z.number() });
const ItemRow = z.object({ id: z.number(), tags: Tags, priority: z.number(), attempt: z.number(), leased: z.number(), visible_at: z.number(), created_at: z.number(), body: z.string() });
const RemovedRow = z.object({ id: z.number(), body: z.string(), tags: Tags });
const BodyRow = z.object({ id: z.number(), body: z.string() });
/** A dead-letter page cursor: an id this queue handed out. */
const Cursor = z.string().regex(/^\d+$/, 'a dead-letter cursor is its id');
/** An id this queue may have handed out. */
const ItemId = z.string().regex(/^\d{1,15}$/);
const RECLASSIFY_BATCH = 500;
/** SQLite reads a negative `LIMIT` as no limit. */
const NO_LIMIT = -1;
/** Columns a table created with only the base ones gains, and how its rows fill them. */
const ADDED_COLUMNS = [
  ['priority', 'REAL NOT NULL DEFAULT 0', undefined],
  ['tags', 'TEXT', undefined],
  ['created_at', 'INTEGER NOT NULL DEFAULT 0', 'visible_at'],
] as const;
/** The columns each table holds. */
const QUEUE_COLUMNS = { id: 'INTEGER', name: 'TEXT', body: 'TEXT', visible_at: 'INTEGER', lease_token: 'TEXT', lease_until: 'INTEGER', attempt: 'INTEGER', dedupe_key: 'TEXT', priority: 'REAL', tags: 'TEXT', created_at: 'INTEGER' };
const HOLD_COLUMNS = { name: 'TEXT', tag: 'TEXT', info: 'TEXT', created_at: 'INTEGER' };
const DEAD_COLUMNS = { id: 'INTEGER', name: 'TEXT', body: 'TEXT', error: 'TEXT', at: 'INTEGER' };
const ColumnRow = z.object({ name: z.string() });

/*
 * The filter every query shares, as one static statement. Parameters, in order (see `filterParams`): the tags that
 * must all be carried (JSON, '[]' for none), whether to require one of the next list, that list, the lease condition
 * (-1 any, 0 unleased, 1 leased) and the visibility condition (likewise), each followed by the clock, then each bound
 * on priority and visibility time as a flag and a value.
 */
const LIVE = '(lease_token IS NOT NULL AND lease_until > ?)';
const VISIBLE = '(CASE WHEN lease_token IS NULL THEN visible_at <= ? ELSE lease_until <= ? END)';
/** When an item can next be leased: its delay, or its lease deadline. */
const DUE = 'coalesce(lease_until, visible_at)';
const FILTER = `NOT EXISTS (SELECT 1 FROM json_each(?) AS w WHERE NOT EXISTS (SELECT 1 FROM json_each(coalesce(tags, '[]')) AS c WHERE c.value = w.value))
  AND (? = 0 OR EXISTS (SELECT 1 FROM json_each(coalesce(tags, '[]')) AS c WHERE c.value IN (SELECT value FROM json_each(?))))
  AND (? = -1 OR ${LIVE} = ?)
  AND (? = -1 OR ${VISIBLE} = ?)
  AND (? = 0 OR priority >= ?) AND (? = 0 OR priority <= ?)
  AND (? = 0 OR ${DUE} > ?) AND (? = 0 OR ${DUE} < ?)`;
const flag = (value: boolean | undefined): number => (value === undefined ? -1 : Number(value));
const filterParams = (f: QueueFilter, at: number): (string | number)[] => [
  JSON.stringify(f.tags ?? []),
  Number(f.anyTag !== undefined),
  JSON.stringify(f.anyTag ?? []),
  flag(f.leased), at, flag(f.leased),
  flag(f.visible), at, at, flag(f.visible),
  ...[f.minPriority, f.maxPriority, f.visibleAfter, f.visibleBefore].flatMap((v) => (v === undefined ? [0, 0] : [1, v])),
];

/** Each list order: its `ORDER BY`, the condition for rows after a cursor, and that condition's values. */
const ORDERS: Readonly<Record<QueueOrder, { by: string; after: string; values(p: ReturnType<typeof parseListCursor>): SqlValue[] }>> = {
  id: { by: 'id', after: 'id > ?', values: (p) => [p.id] },
  visibleAt: { by: `${DUE}, id`, after: `(${DUE}, id) > (?, ?)`, values: (p) => [p.visibleAt, p.id] },
  next: { by: `priority DESC, ${DUE}, id`, after: `(priority < ? OR (priority = ? AND (${DUE}, id) > (?, ?)))`, values: (p) => [p.priority, p.priority, p.visibleAt, p.id] },
};
const CountRow = z.object({ n: z.number() });
const DeadRow = z.object({ id: z.number(), body: z.string(), error: z.string(), at: z.number() });
const DEAD_LIMIT = 100;

/** Add the columns an existing table lacks. */
function addColumns(db: SqliteDatabase, table: string): void {
  const have = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((r) => ColumnRow.parse(r).name));
  for (const [column, type, from] of ADDED_COLUMNS) {
    if (have.has(column)) {continue;}
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    if (from && have.has(from)) {db.exec(`UPDATE ${table} SET ${column} = ${from}`);}
  }
}

/**
 * Create a `@ayepi/work` {@link Queue} on `db` (tables `<prefix>queue`, `<prefix>queue_hold` and `<prefix>queue_dead`).
 *
 * @example
 * ```ts
 * const bulk = sqliteQueue(db, { name: 'bulk' })        // a separate queue for a noisy type
 * const ingest = defineWork('ingest', handler, { queue: bulk })
 * ```
 */
export function sqliteQueue(db: SqliteDatabase, opts: SqliteQueueOptions = {}): SqliteQueue {
  const { prefix, now } = resolveOptions(opts);
  const name = opts.name ?? 'default';
  const t = `${prefix}queue`;
  const dt = `${prefix}queue_dead`;
  const ht = `${prefix}queue_hold`;
  const prioritized = opts.priority !== false;
  const classify = opts.classify;
  createTables(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS ${t} (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, body TEXT NOT NULL, visible_at INTEGER NOT NULL,
        lease_token TEXT, lease_until INTEGER, attempt INTEGER NOT NULL DEFAULT 0, dedupe_key TEXT,
        priority REAL NOT NULL DEFAULT 0, tags TEXT, created_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ${ht} (name TEXT NOT NULL, tag TEXT NOT NULL, info TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (name, tag));
      CREATE TABLE IF NOT EXISTS ${dt} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, body TEXT NOT NULL, error TEXT NOT NULL, at INTEGER NOT NULL);`);
    addColumns(db, t);
  }, { [t]: QUEUE_COLUMNS, [ht]: HOLD_COLUMNS, [dt]: DEAD_COLUMNS });
  db.exec(`DROP INDEX IF EXISTS ${t}_ready;
    CREATE INDEX IF NOT EXISTS ${t}_ready_p ON ${t}(name, priority DESC, visible_at) WHERE lease_token IS NULL;
    CREATE INDEX IF NOT EXISTS ${t}_leased ON ${t}(name, lease_until) WHERE lease_token IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ${t}_dedupe ON ${t}(name, dedupe_key) WHERE dedupe_key IS NOT NULL;`);
  /* `tags` is NULL for an item nothing classified (no tags given and no classifier): its statements leave it out */
  const inserts = (columns: string, marks: string): { plain: SqliteStatement; once: SqliteStatement } => ({
    plain: db.prepare(`INSERT INTO ${t} (name, body, visible_at, priority, created_at${columns}) VALUES (?, ?, ?, ?, ?${marks})`),
    once: db.prepare(`INSERT INTO ${t} (name, body, visible_at, priority, created_at${columns}, dedupe_key) VALUES (?, ?, ?, ?, ?${marks}, ?) ON CONFLICT DO NOTHING`),
  });
  const untagged = inserts('', '');
  const tagged = inserts(', tags', ', ?');
  const reclaim = db.prepare(`UPDATE ${t} SET lease_token = NULL, lease_until = NULL, attempt = attempt + 1
    WHERE name = ? AND lease_token IS NOT NULL AND lease_until <= ?`);
  const free = `NOT EXISTS (SELECT 1 FROM json_each(q.tags) AS c JOIN ${ht} AS h ON h.tag = c.value WHERE h.name = q.name)`;
  const lease = db.prepare(`UPDATE ${t} SET lease_token = ?, lease_until = ?
    WHERE id IN (SELECT id FROM ${t} AS q WHERE name = ? AND lease_token IS NULL AND visible_at <= ? AND ${free}
      ORDER BY priority DESC, visible_at, id LIMIT ?)
    RETURNING id, body, attempt, priority`);
  const extend = db.prepare(`UPDATE ${t} SET lease_until = ? WHERE id = ? AND lease_token = ?`);
  const remove = db.prepare(`DELETE FROM ${t} WHERE id = ? AND lease_token = ?`);
  const putBack = db.prepare(`UPDATE ${t} SET lease_token = NULL, lease_until = NULL, attempt = ?, visible_at = ? WHERE id = ? AND lease_token = ?`);
  const bury = db.prepare(`INSERT INTO ${dt} (name, body, error, at) VALUES (?, ?, ?, ?)`);
  const depth = db.prepare(`SELECT count(*) AS n FROM ${t} WHERE name = ?`);
  const graveyard = db.prepare(`SELECT id, body, error, at FROM ${dt} WHERE name = ? AND id > ? ORDER BY id LIMIT ?`);
  const graves = db.prepare(`SELECT count(*) AS n FROM ${dt} WHERE name = ?`);
  /* an empty `info` is a hold without one (JSON is never empty) */
  const holdTag = db.prepare(`INSERT INTO ${ht} (name, tag, info, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (name, tag) DO UPDATE SET info = excluded.info`);
  const releaseTag = db.prepare(`DELETE FROM ${ht} WHERE name = ? AND tag = ?`);
  const held = db.prepare(`SELECT tag, info, created_at AS at FROM ${ht} WHERE name = ? ORDER BY tag`);
  const counted = db.prepare(`SELECT count(*) AS n FROM ${t} WHERE name = ? AND ${FILTER}`);
  const tagCounts = db.prepare(`SELECT c.value AS tag, count(*) AS n FROM ${t} AS q, json_each(q.tags) AS c
    WHERE q.name = ? AND substr(c.value, 1, length(?)) = ? GROUP BY c.value`);
  const pages = new Map<string, SqliteStatement>();
  /** The list statement for an order, with or without a cursor (prepared on first use). */
  const page = (order: QueueOrder, continued: boolean): SqliteStatement => {
    const key = `${order}:${continued}`;
    let statement = pages.get(key);
    if (!statement) {
      statement = db.prepare(`SELECT id, coalesce(tags, '[]') AS tags, priority, attempt + (lease_token IS NOT NULL) AS attempt,
          ${LIVE} AS leased, ${DUE} AS visible_at, created_at, body
        FROM ${t} WHERE name = ? AND ${FILTER}${continued ? ` AND ${ORDERS[order].after}` : ''} ORDER BY ${ORDERS[order].by} LIMIT ?`);
      pages.set(key, statement);
    }
    return statement;
  };
  const matching = db.prepare(`SELECT id, body, coalesce(tags, '[]') AS tags FROM ${t} WHERE name = ? AND ${FILTER} ORDER BY id LIMIT ?`);
  /* an absent change keeps the column: each flag says whether its value applies */
  const change = db.prepare(`UPDATE ${t} SET body = CASE WHEN ? THEN ? ELSE body END, tags = CASE WHEN ? THEN ? ELSE tags END,
    priority = CASE WHEN ? THEN ? ELSE priority END WHERE name = ? AND id = ? AND NOT ${LIVE}`);
  const erase = db.prepare(`DELETE FROM ${t} WHERE id IN (SELECT value FROM json_each(?))`);
  const unclassified = db.prepare(`SELECT id, body FROM ${t} WHERE name = ? AND tags IS NULL ORDER BY id LIMIT ?`);
  const classified = db.prepare(`UPDATE ${t} SET tags = ? WHERE id = ? AND tags IS NULL`);
  /** The lease of a handle this queue issued, or `null` for anything else. */
  const leaseOf = (pulled: PulledWork): z.infer<typeof Lease> | null => {
    const parsed = Lease.safeParse(pulled.handle);
    return parsed.success ? parsed.data : null;
  };

  return {
    push(body, o) {
      const at = now();
      const row: SqlValue[] = [name, body, at + (o?.delay ?? 0), prioritized ? queuePriority(o?.priority) : 0, at];
      const to = classify || o?.tags?.length ? tagged : untagged;
      if (to === tagged) {row.push(JSON.stringify(mergeTags(o?.tags, classify?.(body))));}
      if (o?.dedupeKey) {to.once.run(...row, o.dedupeKey);}
      else {to.plain.run(...row);}
    },
    pop(max, visibility) {
      const at = now();
      reclaim.run(name, at);
      const token = crypto.randomUUID();
      const rows = lease.all(token, at + visibility, name, at, max).map((r) => LeasedRow.parse(r));
      rows.sort((a, b) => b.priority - a.priority || a.id - b.id); // RETURNING has no order
      return rows.map((r) => ({ body: r.body, handle: { id: r.id, token }, attempt: r.attempt + 1 }));
    },
    heartbeat(pulled, visibility) {
      const l = leaseOf(pulled);
      if (l) {extend.run(now() + visibility, l.id, l.token);}
    },
    ack(pulled) {
      const l = leaseOf(pulled);
      if (l) {remove.run(l.id, l.token);}
    },
    fail(pulled, delay) {
      const l = leaseOf(pulled);
      if (l) {putBack.run(pulled.attempt, now() + (delay ?? 0), l.id, l.token);} // this delivery is spent; next pop is attempt + 1
    },
    deadLetter(body, error) {
      bury.run(name, body, error, now());
    },
    size() {
      return CountRow.parse(depth.get(name)).n;
    },
    hold(tag, info) {
      holdTag.run(name, tag, info === undefined ? '' : JSON.stringify(info), now());
    },
    release(tag) {
      releaseTag.run(name, tag);
    },
    holds() {
      return held.all(name).map((r) => {
        const h = HoldRow.parse(r);
        const info: unknown = h.info === '' ? undefined : JSON.parse(h.info);
        return { tag: h.tag, ...(info === undefined ? {} : { info }), createdAt: h.at };
      });
    },
    count(filter = {}) {
      return CountRow.parse(counted.get(name, ...filterParams(filter, now()))).n;
    },
    countBy(tagPrefix) {
      const rows = tagCounts.all(name, tagPrefix, tagPrefix).map((r) => TagCountRow.parse(r));
      return Object.fromEntries(rows.map((r) => [r.tag, r.n]));
    },
    list(o = {}) {
      const at = now();
      const order = o.order ?? 'id';
      const cursor = o.after === undefined ? [] : ORDERS[order].values(parseListCursor(order, o.after));
      const rows = page(order, cursor.length > 0).all(at, name, ...filterParams(o, at), ...cursor, o.limit ?? DEFAULT_LIST_LIMIT);
      return rows.map((r) => {
        const i = ItemRow.parse(r);
        return {
          id: String(i.id),
          tags: i.tags,
          priority: i.priority,
          attempt: i.attempt,
          leased: i.leased === 1,
          visibleAt: i.visible_at,
          createdAt: i.created_at,
          cursor: listCursor(order, { id: i.id, priority: i.priority, visibleAt: i.visible_at }),
          ...(o.bodies ? { body: i.body } : {}),
        };
      });
    },
    update(id, changes) {
      if (!ItemId.safeParse(id).success) {return false;}
      const set = (value: SqlValue | undefined): [number, SqlValue] => (value === undefined ? [0, 0] : [1, value]);
      const priority = prioritized && changes.priority !== undefined ? queuePriority(changes.priority) : undefined;
      const tags = changes.tags === undefined ? undefined : JSON.stringify(mergeTags(changes.tags));
      return change.run(...set(changes.body), ...set(tags), ...set(priority), name, Number(id), now()).changes === 1;
    },
    remove(filter) {
      assertRemoveFilter(filter);
      const match: QueueFilter = { tags: filter.tags, anyTag: filter.anyTag, leased: false };
      return atomic(db, () => {
        const rows = matching.all(name, ...filterParams(match, now()), filter.limit ?? NO_LIMIT).map((r) => RemovedRow.parse(r));
        erase.run(JSON.stringify(rows.map((r) => r.id)));
        return rows.map((r) => ({ id: String(r.id), body: r.body, tags: r.tags }));
      });
    },
    reclassify(batch = RECLASSIFY_BATCH) {
      if (!classify) {return 0;}
      return atomic(db, () => {
        const rows = unclassified.all(name, batch).map((r) => BodyRow.parse(r));
        for (const r of rows) {classified.run(JSON.stringify(mergeTags(classify(r.body))), r.id);}
        return rows.length;
      });
    },
    dead(request = {}) {
      const { limit = DEAD_LIMIT, after = '0' } = typeof request === 'number' ? { limit: request } : request;
      return graveyard.all(name, Number(Cursor.parse(after)), limit).map((r) => {
        const d = DeadRow.parse(r);
        return { ...d, id: String(d.id) };
      });
    },
    deadCount() {
      return CountRow.parse(graves.get(name)).n;
    },
  };
}
