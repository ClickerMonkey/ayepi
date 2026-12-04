<!--
ayepi-postgres.md — reference for `@ayepi/postgres`, written for coding agents.

Copy this file into any project that depends on `@ayepi/postgres` (e.g. into your repo's
`docs/` or `.claude/` directory) and reference it from your agents and slash commands.
It documents the public API, the patterns the package expects, and how it works under the
hood, with copy-pasteable examples. Keep it in sync with the installed package version.
-->

# `@ayepi/postgres` — Postgres backends

The `@ayepi/work` ports and an `@ayepi/rate` store on **Postgres**, through a pool you create (a
[node-postgres](https://node-postgres.com) `pg.Pool`). Your application's own tables and every ayepi port can
share one database; any number of replicas may use it at once. A deployment that already runs Postgres needs no
other service for its queues, claims, counters, wake-ups and rate limits.

| Export | Port | Tables |
|---|---|---|
| `postgresQueue(pool, opts?)` | `@ayepi/work` `Queue` (`FOR UPDATE SKIP LOCKED` leases, at-least-once, priority, tags, holds, dead letters) | `<prefix>queue`, `<prefix>queue_hold`, `<prefix>queue_dead` |
| `postgresStore(pool, opts?)` | `@ayepi/work` `Store` (TTL, atomic `setIfNotExists`, atomic `increment`) | `<prefix>kv` |
| `postgresPubSub(pool, opts?)` | `@ayepi/work` `PubSub` (`LISTEN`/`NOTIFY`, polling fallback) | `<prefix>pubsub` |
| `postgresBackend(pool, opts?)` | all three work ports, to spread into `createWork` | the above |
| `postgresRateStore(pool, opts?)` from `@ayepi/postgres/rate` | `@ayepi/rate` `RateLimitStore` (every algorithm, weighted costs) | `<prefix>rate_counter`, `<prefix>rate_bucket` |

Every store also keeps `<prefix>migrations` (see [Schema and migrations](#schema-and-migrations)). The rate store
is a separate entry, `@ayepi/postgres/rate`, so the main entry never loads `@ayepi/rate` (an optional peer).

```sh
pnpm add @ayepi/postgres @ayepi/work pg zod
# plus @ayepi/rate for the rate store
```

```ts
import pg from 'pg'
import { createWork, defineWork } from '@ayepi/work'
import { limiter } from '@ayepi/rate'
import { postgresBackend } from '@ayepi/postgres'
import { postgresRateStore } from '@ayepi/postgres/rate'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 })
pool.on('error', (err) => log.warn('idle postgres client failed', err))   // pg requires a handler

const backend = postgresBackend(pool)
await backend.ready                                                         // tables exist (optional: every call waits)
const work = createWork({ work: [run] as const, ...backend })
const spend = limiter({ limit: 5_000_000, window: 86_400_000, store: postgresRateStore(pool) })

// at shutdown
await work.stop()
backend.pubsub.close()
await pool.end()
```

## The pool port

```ts
interface PgResult { readonly rows: readonly unknown[]; readonly rowCount: number | null }
interface PgQueryable { query(text: string, values?: unknown[]): Promise<PgResult> }
interface PgNotification { readonly channel: string; readonly payload?: string }

interface PgClient extends PgQueryable {
  release(destroy?: boolean | Error): void
  on(event: 'notification', listener: (message: PgNotification) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'end', listener: () => void): unknown
}

interface PgPool extends PgQueryable { connect(): Promise<PgClient> }
```

A `pg.Pool` satisfies `PgPool` as is; `pg` is not a dependency of this package, so the application picks its
version, size, TLS and timeouts. Every read row is parsed with a zod schema (`bigint` columns accept the string `pg`
returns), so a table that does not match fails loudly.

| Pool use | By |
|---|---|
| `pool.query` (single statements, autocommit) | every queue and store operation, `publish`, polling |
| **one client held while anything is subscribed** | `postgresPubSub` (`LISTEN`), shared by every pub/sub on the pool |
| one client per transaction | migrations, each `postgresRateStore` hit and `reset` |

> **Pool size.** Listening keeps one of the pool's connections for as long as anyone is subscribed, however many
> pub/subs (channels) share the pool. Give the pool a `max` of at least 2, sized for the work engine's
> concurrency plus that one; a pool of 1 would leave nothing for queries. Each *separate* pool listens on its own.
> To keep listening out of the pool entirely, pass [`listenClient`](#postgrespubsub).

Options every store takes (`PostgresOptions`):

| Option | Default | |
|---|---|---|
| `prefix` | `'ayepi_'` | Prefix of every table (and the pub/sub channel). Letters, digits and `_`, not starting with a digit, at most 40 characters (`Prefix`, a zod schema, checks it; anything else throws). Lower-cased, as Postgres folds unquoted names. |
| `schema` | the connection's `current_schema()` | Schema of every table, index, the migrations table, the advisory-lock keys and the pub/sub channel. Same characters as a prefix, at most 63 (`Schema`, a zod schema); lower-cased. Created when missing (which needs `CREATE` on the database; an existing schema only needs use of it). |
| `now` | the server clock | Clock (epoch ms), for tests. Without it every deadline and expiry is computed from the database's `statement_timestamp()`, so replicas with skewed clocks agree. (`postgresRateStore` takes no `now`; it uses the time each hit passes.) |

## Schema and migrations

Each store migrates its own tables on construction: one transaction that takes an advisory lock
(`pg_advisory_xact_lock` on the prefix), creates `<prefix>migrations` (`component`, `version`), runs every step
the database has not run yet and records the version (a step that adds an index to a large table holds its lock
while it builds). Replicas starting together migrate once; a failed migration
rolls back entirely. `store.ready` settles when the migration is done (and rejects with its error); every
operation awaits it, so awaiting `ready` yourself only surfaces a failure at startup instead of on first use.
`postgresBackend(...).ready` waits for all three.

**Table checks.** On every start, after migrating, each store compares the columns of its tables (and of the
migrations table) with what it uses, read from the catalog for exactly the table its statements resolve to. A
missing column, a column of another type, or an extra `NOT NULL` column without a default rejects `ready` with a
`PostgresTableError` naming the table and each difference, and records no migration: something else (another
application, an older backend) owns a table under that prefix. Choose another prefix or schema, or alter or drop
it. Extra columns that fill themselves are accepted.

`migrate(pool, prefix, component, steps, { schema?, tables? })` and `transaction(pool, fn)` are exported for the same pattern in
application code: `transaction` checks out a client, runs `fn` between `BEGIN` and `COMMIT`, and on any error
closes the connection (which rolls the transaction back) and rethrows.

## `postgresQueue`

```ts
function postgresQueue(pool: PgPool, opts?: PostgresQueueOptions): PostgresQueue

interface PostgresQueueOptions extends PostgresOptions {
  readonly name?: string        // which queue in the shared table (default 'default')
  readonly priority?: boolean   // lease higher PushOptions.priority first (default true); false = oldest first
  readonly classify?: (body: string) => readonly string[]  // tags derived at push, added to PushOptions.tags
}

interface PostgresQueue extends Queue, QueueHolds, QueueQueries {   // every operation returns a promise
  readonly ready: Promise<void>
  reclassify(batch?: number): Promise<number>           // classify items with no tags recorded (default 500)
  size(): Promise<number>                               // items in this queue, leased or not
  dead(page?: number | { limit?: number; after?: string }): Promise<PostgresDeadLetter[]>  // { id, body, error, at }, oldest first (default 100)
  deadCount(): Promise<number>
}
// push, hold, release, update and remove take an optional last argument: a PgQueryable to run on
//   push(body, opts?, client?)  hold(tag, info?, client?)  release(tag, client?)
//   update(id, changes, client?)  remove(filter, client?)
```

One row per item: `visible_at` (epoch ms), `lease_token`, `attempt` (receives so far), `dedupe_key`, `priority`
(`double precision`), `tags` (`text[]`, `NULL` when nothing classified the item). An item is
visible when `visible_at` has passed. Leasing moves `visible_at` to the lease deadline, so a lapsed lease is an
item with a token whose `visible_at` has passed. Two partial indexes on `(name, priority DESC, visible_at, id)` —
one for leased rows, one for unleased rows — serve the lease statement without a sort or a table scan (`<clock>` is the statement's
time, see `now` above):

```sql
WITH reclaim AS MATERIALIZED (            -- lapsed leases: redelivered first
  SELECT id FROM <prefix>queue WHERE name = $2 AND lease_token IS NOT NULL AND visible_at <= <clock> AND <not held>
  ORDER BY priority DESC, visible_at, id LIMIT $3 FOR UPDATE SKIP LOCKED),
ready AS MATERIALIZED (                   -- then fresh or failed-back items, for the rest of the batch
  SELECT id FROM <prefix>queue WHERE name = $2 AND lease_token IS NULL AND visible_at <= <clock> AND <not held>
  ORDER BY priority DESC, visible_at, id LIMIT greatest($3 - (SELECT count(*) FROM reclaim), 0) FOR UPDATE SKIP LOCKED)
UPDATE <prefix>queue AS q SET lease_token = $4, visible_at = <clock> + visibility, attempt = q.attempt + 1
WHERE q.id = ANY(ARRAY(SELECT id FROM reclaim UNION ALL SELECT id FROM ready))
RETURNING q.id, q.body, q.attempt, q.priority, q.visible_at
-- <not held>: NOT coalesce(tags && (SELECT array_agg(tag) FROM <prefix>queue_hold WHERE name = $2), false)
```

- `push(body, { delay?, dedupeKey?, priority?, tags? })` — visible after `delay`. A non-empty `dedupeKey` collapses pushes while the
  first is in the queue (a partial unique index on `(name, dedupe_key)`); once it is acked the key is free.
- `pop(max, visibility)` — the statement above. As the port contract asks, items whose lease lapsed are
  **reclaimed before** fresh ones are leased (each group highest priority, then oldest deadline first); held items
  are passed over; concurrent workers in any replica skip each other's locked rows, so no item is leased twice and
  nobody waits. Results are returned by priority, then id.
  `attempt` is the receive count: `1` on the first receive, `+1` on every redelivery and every receive after a
  `fail`, which is what the engine's [retry handoff](./ayepi-work-ports.md#retry--reschedule-handoff) live-delivery
  guard relies on.
- `heartbeat(pulled, visibility)` moves the deadline to the clock plus `visibility`; `ack` deletes the row;
  `fail(pulled, delay?)` clears the token and makes it visible after `delay`. All three match on `id` **and**
  `lease_token`: once another worker has leased the item, a stale holder's call changes nothing. (A holder whose
  lease lapsed but was not yet re-leased matches too, as on any visibility-timeout queue.) A handle this queue did not
  issue is ignored.
- Durations (`delay`, `visibility`) are whole milliseconds in the database: a fraction (a jittered backoff) rounds
  up, a negative value counts as 0.
- `deadLetter(body, error)` writes to `<prefix>queue_dead`; `dead` pages through it (`after`: the last id of the
  previous page) and `deadCount` counts it. Dead-lettering and the ack
  that removes the item are two statements: if the ack fails (or the worker dies between them), the item is
  redelivered and may be dead-lettered a second time. That is at-least-once; consumers of `queue_dead` should
  tolerate duplicates.
- Give a work type its own queue by name: `defineWork('ingest', h, { queue: postgresQueue(pool, { name: 'bulk' }) })`.
  Named queues share the tables and never see each other's items.

### Priority, tags, holds and queries

The contract is the work port's
([priority, tags, holds and queries](./ayepi-work-ports.md#priority-tags-holds-and-queries)); through the engine,
use [`hold`/`release`/`cancelQueued`](./ayepi-work.md#holding-and-cancelling-queued-work-by-tag).

```ts
const queue = postgresQueue(pool, {
  classify: (body) => { const e = JSON.parse(body); return [`type:${e.type}`] },  // the engine envelope
})
await queue.hold('tenant:acme', { reason: 'spend cap' })
await queue.countBy('type:')                                  // { 'type:ingest': 120 }
await queue.list({ tags: ['run:7'], leased: false })          // { id, tags, priority, attempt, leased, visibleAt, createdAt, cursor }
await queue.list({ order: 'next', leased: false, limit: 10 }) // what is next in line
await queue.update(item.id, { tags: [...item.tags, 'run:7'] })

// hold and remove together with the application's own writes
await transaction(pool, async (c) => {
  await queue.hold('run:7', undefined, c)
  const removed = await queue.remove({ tags: ['run:7'] }, c)   // { id, body, tags }
  await c.query('UPDATE runs SET state = $1 WHERE id = $2', ['stopped', 7])
})
```

A call given a client takes effect when that client's transaction commits; rows it removes or updates stay locked
until then (pops skip them). `remove` alone leaves the engine's group counters open: for engine work use
`cancelQueued` with `onRemoved`.

- Tags are indexed with GIN, which serves `count`, `list` and `remove` by tag. `countBy` reads every item of the queue.
- Holds live in `<prefix>queue_hold`, keyed by queue name and tag. A hold is checked inside the lease statement, so
  a pop walks past the held items ahead of the eligible ones: about 1 ms per thousand held rows on a local server
  (50 ms behind 50,000). Higher-priority eligible work is found before it reaches lower-priority held rows. To drop
  a large backlog for good, remove it instead of holding it.
- Items delayed into the future are walked the same way when their priority is above the eligible work's.
- `remove` takes `FOR UPDATE SKIP LOCKED`, so it never waits on a worker or another remover.
- `reclassify` is for items pushed with neither a classifier nor tags: call it until it resolves `0`.

## `postgresStore`

```ts
function postgresStore(pool: PgPool, opts?: PostgresStoreOptions): PostgresStore

interface PostgresStoreOptions extends PostgresOptions {
  readonly sweepEvery?: number                 // delete expired keys every N writes (default 1000)
  readonly onError?: (err: unknown) => void    // a failed sweep (default: ignored)
}

interface PostgresStore extends Store {   // every operation returns a promise
  readonly ready: Promise<void>
  keys(prefix: string, options?: { limit?: number; after?: string }): Promise<string[]>  // live keys, byte order
  deletePrefix(prefix: string, client?: PgQueryable): Promise<number>
  sweep(): Promise<number>               // delete every expired key; resolves to the count
}
```

- `get` never returns an expired key (lazy expiry). `set(key, value, ttl?)` overwrites; no `ttl` (or `0`) keeps the
  key until it is deleted. A fractional `ttl` rounds up to whole milliseconds.
- `setIfNotExists(key, value, ttl?)` is one `INSERT … ON CONFLICT (key) DO UPDATE … WHERE <the key expired>`: it
  inserts, or takes over an **expired** key. A concurrent claimant blocks on the row, then re-checks the condition
  against the winner's committed row, so exactly one caller wins across every replica.
- `increment(key, by, ttl?)` is one `INSERT … ON CONFLICT DO UPDATE … RETURNING` on a `bigint` value: every
  concurrent increment counts, an expired key counts from 0, and a given `ttl` restarts with every increment. `by`
  must be a safe integer; anything else rejects with a `TypeError` before touching the database.
- `keys` and `deletePrefix` read a key range from an index on `key COLLATE "C"`, so their cost follows the number
  of matching keys. `deletePrefix` deletes expired keys too and refuses an empty prefix.
- Expired rows are deleted before every `sweepEvery`-th write, or by `sweep()` (for example on a timer). A sweep
  deletes only rows that are expired when it reaches them: a key revived concurrently (by `set` or a claim) is
  skipped. A failed sweep goes to `onError` and never fails the write that triggered it.

## `postgresPubSub`

```ts
function postgresPubSub(pool: PgPool, opts?: PostgresPubSubOptions): PostgresPubSub

interface PostgresPubSubOptions extends PostgresOptions {
  readonly listen?: boolean        // LISTEN for other replicas' messages (default true); false = poll only
  readonly listenClient?: () => PgListenClient  // listen outside the pool: () => new pg.Client(url)
  readonly poll?: number           // poll interval when not listening, or while reconnecting (ms, default 250)
  readonly retention?: number      // keep messages this long for pollers and catch-up (ms, default 60 000)
  readonly maxBackoff?: number     // longest wait between reconnects (ms, default 5 000; the first is 100)
  readonly onError?: (err: unknown) => void   // a failed listen, reconnect, poll or prune (all retried); a listener that threw
}

interface PostgresPubSub extends PubSub {
  readonly ready: Promise<void>
  publish(message: string): Promise<void>
  readonly listening: Promise<void>   // settles once subscribers receive other replicas' messages
  close(): void   // stop listening and polling, drop subscribers
}
```

- **Publish** is one statement: insert the message into `<prefix>pubsub` and `pg_notify('<prefix>pubsub',
  '<id>:<origin>[:<body>]')`. Bodies up to 7000 bytes (UTF-8 bytes, not characters) ride in the notification; a
  larger body (Postgres caps a payload just under 8000 bytes) is sent as `<id>:<origin>` and read from the table.
  This process's subscribers hear the message at once; other replicas hear it on commit. Old messages are pruned
  before every 100th publish; a failed prune goes to `onError` and never fails the publish.
- **Listening** runs while someone is subscribed, and a subscriber hears only messages published from the moment
  `listening` settles (earlier ones may be missed):

  ```ts
  pubsub.subscribe(onMessage)
  await pubsub.listening      // anything published from here on, by any replica, arrives
  ```

  It settles once the starting position is read and the instance is listening (or polling, if listening failed),
  resolves at once while nobody is subscribed, and rejects if the migration failed. An instance's own messages come
  back as notifications and are skipped (each has a random origin).
- **One connection.** Every pub/sub on the same pool shares one `LISTEN` connection, each on its own channel; the
  last unsubscribe (or `close`) of all of them closes it. With `listenClient`, that connection is a client of its
  own, outside the pool: return an **unconnected** client (it is connected, and replaced after a failure, by the
  pub/sub), and pass the *same function* to every pub/sub that should share it.

  ```ts
  const listenClient = () => new pg.Client(process.env.DATABASE_URL)
  const progress = postgresPubSub(pool, { prefix: 'progress_', listenClient })
  const settings = postgresPubSub(pool, { prefix: 'settings_', listenClient })
  ```
- **Listeners are isolated.** One that throws is reported to `onError`; the others still hear the message, and
  `publish` does not fail.
- **The cursor.** Each instance keeps the highest id it has handled. A notification for the next id carrying its
  body is delivered as is. A notification without a body, or for an id past the next one (rows in between not read
  yet), reads the table from the cursor up to that id, page by page (500 rows each), so nothing in between is
  stepped over.
- **Reconnect.** If the listening connection errors or ends (a restart, a failover, `pg_terminate_backend`), the
  instance polls the table every `poll` ms and reconnects with backoff (100 ms doubling to `maxBackoff`). Once
  `LISTEN` succeeds it stops polling and reads every row past its cursor, page by page, so a backlog of any size
  published while it was down is delivered, each message once.
- **Late commits.** Ids come from a sequence at insert time, so a publish can commit after one with a higher id.
  When a read steps over an id that is not visible yet, the id is remembered as a **gap**:
  - while listening, the late message's own notification delivers it when it commits;
  - while polling (connection down, or `listen: false`), every poll re-checks the open gaps and delivers any that
    appeared;
  - either way it is delivered once, and a gap is closed when delivered.
  A gap is forgotten after `retention`, and at most the 1024 newest gaps are kept (an id that never commits — a
  rolled-back publish — is a gap too). A late message is missed only if it commits after its gap was forgotten:
  later than `retention`, or behind more than 1024 newer gaps.
- **`listen: false`** polls the table only — for a pool behind a transaction-mode connection pooler (PgBouncer),
  which cannot hold a `LISTEN`.
- Pub/sub is best-effort for `@ayepi/work` (waiters also poll the store): a message older than `retention` is gone,
  and a lost message only delays a wake-up.

## `postgresBackend`

```ts
function postgresBackend(pool: PgPool, opts?: PostgresBackendOptions): PostgresBackend
// opts: { prefix?, schema?, now?, queue?: { name?, priority?, classify? }, store?: { sweepEvery?, onError? }, pubsub?: { listen?, listenClient?, poll?, retention?, maxBackoff?, onError? } }
// → { queue: PostgresQueue; store: PostgresStore; pubsub: PostgresPubSub; ready: Promise<void> }
```

## `postgresRateStore`

```ts
import { postgresRateStore } from '@ayepi/postgres/rate'

function postgresRateStore(pool: PgPool, opts?: PostgresRateStoreOptions): PostgresRateStore

interface PostgresRateStoreOptions {
  readonly prefix?: string
  readonly schema?: string
  readonly sweepEvery?: number                 // delete rows no algorithm reads any more, every N hits (default 1000)
  readonly idle?: number                       // keep an idle token bucket at least this long (ms, default 10 min)
  readonly onError?: (err: unknown) => void    // a failed sweep (default: ignored)
}
```

Each hit runs `@ayepi/rate`'s own `applyHit` (the single implementation of `fixed-window`, `sliding-window` and
`token-bucket`, with weighted costs): first on empty cells to learn which rows the hit reads (they depend only on
the key, rule and time), then in one transaction that takes an advisory lock on the key, loads those rows, runs the
algorithm on them and upserts what changed. It decides exactly as `memoryStore` does; concurrent hits on one key
from any replica queue on the lock, so a limit of N admits exactly N. The lock is taken on the **base key** (the
part before the first `|`): a sliding window stores `<key>|<windowStart>` rows, so a hit on `x` and a hit on a key
spelled `x|1000` touch the same row and queue on the same lock. `reset(key)` clears the key, its sliding-window
buckets and its token bucket.

Rows expire when no algorithm reads them any more (`counterExpiry`/`bucketExpiry` from `@ayepi/rate`): a window
counter one window after its own window ends (the next sliding window weighs it), and a token bucket once it has
refilled to full and no sooner than `idle` after its last hit (a missing bucket reads as full, so dropping it
changes no decision). Expired rows are deleted after every `sweepEvery`-th hit; a failed sweep goes to `onError`
and never fails the hit, which is already committed.

```ts
import { rateLimitedDoer } from '@ayepi/rate'
const perModel = rateLimitedDoer({ limit: 60, window: 60_000, store: postgresRateStore(pool) })
```

## Guarantees and limits

- **At-least-once.** A worker that dies mid-item leaves the row leased; after the visibility timeout any replica
  receives it again with `attempt + 1`. The work engine's handoff and live-delivery guard turn that into one run.
  A dead letter followed by a failed ack is dead-lettered again on redelivery (see `deadLetter` above).
- **Ordering:** lapsed leases first, then visible items, each highest priority then oldest deadline first, per
  queue; not FIFO under concurrency. Priority is strict (see the port contract).
- **Throughput.** Each pop, ack and heartbeat is one indexed statement; a hot queue's rows are short-lived, so
  autovacuum keeps up on a default configuration. A queue with millions of waiting items is better served by SQS.
- **Pub/sub** is best-effort: see [late commits](#postgrespubsub) for exactly when a message can be missed.
- **Integer counters.** `increment` works on integers (`bigint`), as the work engine's group counter does.
- **No cache store.** For `@ayepi/cache`, use its `memoryCache` or `@ayepi/redis`'s `redisCache`.

## Testing

The unit suite runs on [PGlite](https://pglite.dev) (Postgres compiled to WebAssembly) behind a small `PgPool`
adapter, with no server. `pnpm --filter @ayepi/postgres test:integration` runs the concurrency and work-engine
suite on a real server: `AYEPI_POSTGRES_URL` when set, otherwise a `postgres:16` container (testcontainers,
needs Docker).

See also: [`ayepi-work.md`](./ayepi-work.md), [`ayepi-work-ports.md`](./ayepi-work-ports.md) (the port contracts),
[`ayepi-rate.md`](./ayepi-rate.md), [`ayepi-sqlite.md`](./ayepi-sqlite.md) (the same ports on one SQLite file).
