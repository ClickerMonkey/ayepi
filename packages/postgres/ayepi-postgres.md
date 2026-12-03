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
| `postgresQueue(pool, opts?)` | `@ayepi/work` `Queue` (`FOR UPDATE SKIP LOCKED` leases, at-least-once, dead letters) | `<prefix>queue`, `<prefix>queue_dead` |
| `postgresStore(pool, opts?)` | `@ayepi/work` `Store` (TTL, atomic `setIfNotExists`, atomic `increment`) | `<prefix>kv` |
| `postgresPubSub(pool, opts?)` | `@ayepi/work` `PubSub` (`LISTEN`/`NOTIFY`, polling fallback) | `<prefix>pubsub` |
| `postgresBackend(pool, opts?)` | all three work ports, to spread into `createWork` | the above |
| `postgresRateStore(pool, opts?)` | `@ayepi/rate` `RateLimitStore` (every algorithm, weighted costs) | `<prefix>rate_counter`, `<prefix>rate_bucket` |

Every store also keeps `<prefix>migrations` (see [Schema and migrations](#schema-and-migrations)).

```sh
pnpm add @ayepi/postgres pg zod
# plus @ayepi/work and/or @ayepi/rate, for the ports you use
```

```ts
import pg from 'pg'
import { createWork, defineWork } from '@ayepi/work'
import { limiter } from '@ayepi/rate'
import { postgresBackend, postgresRateStore } from '@ayepi/postgres'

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
| one client held while subscribed | `postgresPubSub` (`LISTEN`) |
| one client per transaction | migrations, each `postgresRateStore` hit and `reset` |

Size the pool for the work engine's concurrency plus one connection per subscribed `postgresPubSub`.

Options every store takes (`PostgresOptions`):

| Option | Default | |
|---|---|---|
| `prefix` | `'ayepi_'` | Prefix of every table (and the pub/sub channel). Letters, digits and `_`, not starting with a digit, at most 40 characters (`Prefix`, a zod schema, checks it; anything else throws). Lower-cased, as Postgres folds unquoted names. |
| `now` | the server clock | Clock (epoch ms), for tests. Without it every deadline and expiry is computed from the database's `statement_timestamp()`, so replicas with skewed clocks agree. (`postgresRateStore` takes no `now`; it uses the time each hit passes.) |

## Schema and migrations

Each store migrates its own tables on construction: one transaction that takes an advisory lock
(`pg_advisory_xact_lock` on the prefix), creates `<prefix>migrations` (`component`, `version`), runs every step
the database has not run yet and records the version. Replicas starting together migrate once; a failed migration
rolls back entirely. `store.ready` settles when the migration is done (and rejects with its error); every
operation awaits it, so awaiting `ready` yourself only surfaces a failure at startup instead of on first use.
`postgresBackend(...).ready` waits for all three.

`migrate(pool, prefix, component, steps)` and `transaction(pool, fn)` are exported for the same pattern in
application code: `transaction` checks out a client, runs `fn` between `BEGIN` and `COMMIT`, and on any error
closes the connection (which rolls the transaction back) and rethrows.

## `postgresQueue`

```ts
function postgresQueue(pool: PgPool, opts?: PostgresQueueOptions): PostgresQueue

interface PostgresQueueOptions extends PostgresOptions {
  readonly name?: string   // which queue in the shared table (default 'default')
}

interface PostgresQueue extends Queue {   // every operation returns a promise
  readonly ready: Promise<void>
  size(): Promise<number>                               // items in this queue, leased or not
  dead(limit?: number): Promise<PostgresDeadLetter[]>   // { body, error, at }, oldest first (default 100)
}
```

One row per item: `visible_at` (epoch ms), `lease_token`, `attempt` (receives so far), `dedupe_key`. An item is
visible when `visible_at` has passed. Leasing moves `visible_at` to the lease deadline, so a lapsed lease needs no
reclaim step: the item is simply visible again.

```sql
WITH picked AS MATERIALIZED (
  SELECT id FROM <prefix>queue WHERE name = $2 AND visible_at <= now
  ORDER BY visible_at, id LIMIT $3 FOR UPDATE SKIP LOCKED)
UPDATE <prefix>queue AS q SET lease_token = $4, visible_at = now + visibility, attempt = q.attempt + 1
FROM picked WHERE q.id = picked.id RETURNING q.id, q.body, q.attempt
```

- `push(body, { delay?, dedupeKey? })` — visible after `delay`. A non-empty `dedupeKey` collapses pushes while the
  first is in the queue (a partial unique index on `(name, dedupe_key)`); once it is acked the key is free.
- `pop(max, visibility)` — the statement above: concurrent workers in any replica skip each other's locked rows,
  so no item is leased twice and nobody waits. Fresh items, items failed back and items whose lease lapsed are all
  picked the same way, oldest deadline first; results are returned oldest first. `attempt` is the receive count:
  `1` on the first receive, `+1` on every redelivery and every receive after a `fail`, which is what the engine's
  [retry handoff](./ayepi-work-ports.md#retry--reschedule-handoff) live-delivery guard relies on.
- `heartbeat(pulled, visibility)` moves the deadline to `now + visibility`; `ack` deletes the row; `fail(pulled,
  delay?)` clears the token and makes it visible after `delay`. All three match on `id` **and** `lease_token`: once
  another worker has leased the item, a stale holder's call changes nothing. (A holder whose lease lapsed but was
  not yet re-leased matches too, as on any visibility-timeout queue.) A handle this queue did not issue is ignored.
- `deadLetter(body, error)` writes to `<prefix>queue_dead`; `dead(limit?)` reads it back.
- Give a work type its own queue by name: `defineWork('ingest', h, { queue: postgresQueue(pool, { name: 'bulk' }) })`.
  Named queues share the tables and never see each other's items.

## `postgresStore`

```ts
function postgresStore(pool: PgPool, opts?: PostgresStoreOptions): PostgresStore

interface PostgresStoreOptions extends PostgresOptions {
  readonly sweepEvery?: number   // delete expired keys every N writes (default 1000)
}

interface PostgresStore extends Store {   // every operation returns a promise
  readonly ready: Promise<void>
  sweep(): Promise<number>               // delete every expired key now; resolves to the count
}
```

- `get` never returns an expired key (lazy expiry). `set(key, value, ttl?)` overwrites; no `ttl` (or `0`) keeps the
  key until it is deleted.
- `setIfNotExists(key, value, ttl?)` is one `INSERT … ON CONFLICT (key) DO UPDATE … WHERE <the key expired>`: it
  inserts, or takes over an **expired** key. A concurrent claimant blocks on the row, then re-checks the condition
  against the winner's committed row, so exactly one caller wins across every replica.
- `increment(key, by, ttl?)` is one `INSERT … ON CONFLICT DO UPDATE … RETURNING` on a `bigint` value: every
  concurrent increment counts, an expired key counts from 0, and a given `ttl` restarts with every increment.
- Expired rows are deleted before every `sweepEvery`-th write, or by `sweep()` (for example on a timer).

## `postgresPubSub`

```ts
function postgresPubSub(pool: PgPool, opts?: PostgresPubSubOptions): PostgresPubSub

interface PostgresPubSubOptions extends PostgresOptions {
  readonly listen?: boolean        // LISTEN for other replicas' messages (default true); false = poll only
  readonly poll?: number           // poll interval when not listening, or while reconnecting (ms, default 250)
  readonly retention?: number      // keep messages this long for pollers and catch-up (ms, default 60 000)
  readonly maxBackoff?: number     // longest wait between reconnects (ms, default 5 000; the first is 100)
  readonly onError?: (err: unknown) => void   // a failed listen, reconnect or poll (all retried)
}

interface PostgresPubSub extends PubSub {
  readonly ready: Promise<void>
  publish(message: string): Promise<void>
  close(): void   // stop listening and polling, drop subscribers
}
```

- **Publish** is one statement: insert the message into `<prefix>pubsub` and `pg_notify('<prefix>pubsub',
  '<id>:<origin>[:<body>]')`. Bodies up to 7000 bytes ride in the notification; a larger body (Postgres caps a
  payload just under 8000 bytes) is sent as `<id>:<origin>` and read back from the table by id. This process's
  subscribers hear the message at once; other replicas hear it on commit.
- **Listening** runs while someone is subscribed: one client checked out of the pool runs `LISTEN`, and a
  subscriber hears only messages published while someone listened. Its own messages come back as notifications
  and are skipped (each instance has a random origin). The last unsubscribe (or `close`) closes that connection.
- **Reconnect.** If the listening connection errors or ends (a restart, a failover, `pg_terminate_backend`), the
  instance polls the table every `poll` ms and reconnects with backoff (100 ms doubling to `maxBackoff`). Once
  `LISTEN` succeeds it stops polling and reads every row past the last id it saw, so messages published while it was
  down are delivered, each once (delivered ids are remembered).
- **`listen: false`** polls the table only — for a pool behind a transaction-mode connection pooler (PgBouncer),
  which cannot hold a `LISTEN`.
- Messages older than `retention` are deleted every 100 publishes. Pub/sub is best-effort for `@ayepi/work`
  (waiters also poll the store), so a lost message only delays a wake-up.

## `postgresBackend`

```ts
function postgresBackend(pool: PgPool, opts?: PostgresBackendOptions): PostgresBackend
// opts: { prefix?, now?, queue?: { name? }, store?: { sweepEvery? }, pubsub?: { listen?, poll?, retention?, maxBackoff?, onError? } }
// → { queue: PostgresQueue; store: PostgresStore; pubsub: PostgresPubSub; ready: Promise<void> }
```

## `postgresRateStore`

```ts
function postgresRateStore(pool: PgPool, opts?: PostgresRateStoreOptions): PostgresRateStore

interface PostgresRateStoreOptions {
  readonly prefix?: string
  readonly sweepEvery?: number   // delete rows no window can read any more, every N hits (default 1000)
  readonly idle?: number         // drop a token bucket idle this long (ms, default 10 min)
}
```

Each hit runs `@ayepi/rate`'s own `applyHit` (the single implementation of `fixed-window`, `sliding-window` and
`token-bucket`, with weighted costs): first on empty cells to learn which rows the hit reads (they depend only on
the key, rule and time), then in one transaction that takes an advisory lock on the key, loads those rows, runs the
algorithm on them and upserts what changed. It decides exactly as `memoryStore` does; concurrent hits on one key
from any replica queue on the lock, so a limit of N admits exactly N. `reset(key)` clears the key, its
sliding-window buckets and its token bucket.

```ts
import { rateLimitedDoer } from '@ayepi/rate'
const perModel = rateLimitedDoer({ limit: 60, window: 60_000, store: postgresRateStore(pool) })
```

## Guarantees and limits

- **At-least-once.** A worker that dies mid-item leaves the row leased; after the visibility timeout any replica
  receives it again with `attempt + 1`. The work engine's handoff and live-delivery guard turn that into one run.
- **Ordering** is best-effort oldest-deadline-first per queue, not FIFO under concurrency.
- **Throughput.** Each pop, ack and heartbeat is one indexed statement; a hot queue's rows are short-lived, so
  autovacuum keeps up on a default configuration. A queue with millions of waiting items is better served by SQS.
- **Pub/sub** is best-effort: a gap in `bigserial` ids that commits late during a poll can be missed, and messages
  past `retention` are gone.
- **Integer counters.** `increment` works on integers (`bigint`), as the work engine's group counter does.
- **No cache store.** For `@ayepi/cache`, use its `memoryCache` or `@ayepi/redis`'s `redisCache`.

## Testing

The unit suite runs on [PGlite](https://pglite.dev) (Postgres compiled to WebAssembly) behind a small `PgPool`
adapter, with no server. `pnpm --filter @ayepi/postgres test:integration` runs the concurrency and work-engine
suite on a real server: `AYEPI_POSTGRES_URL` when set, otherwise a `postgres:16` container (testcontainers,
needs Docker).

See also: [`ayepi-work.md`](./ayepi-work.md), [`ayepi-work-ports.md`](./ayepi-work-ports.md) (the port contracts),
[`ayepi-rate.md`](./ayepi-rate.md), [`ayepi-sqlite.md`](./ayepi-sqlite.md) (the same ports on one SQLite file).
