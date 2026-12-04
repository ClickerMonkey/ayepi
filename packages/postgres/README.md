# @ayepi/postgres

Postgres backends for ayepi, through a [node-postgres](https://node-postgres.com) pool you create:

- **`postgresQueue`**, **`postgresStore`**, **`postgresPubSub`** (or all three as **`postgresBackend`**) — the
  [`@ayepi/work`](https://www.npmjs.com/package/@ayepi/work) ports: a leased, at-least-once queue
  (`FOR UPDATE SKIP LOCKED`) with delays, dedupe and dead letters, a key/value store with an atomic claim and
  counter, and pub/sub over `LISTEN`/`NOTIFY` that falls back to polling while it reconnects.
- **`postgresRateStore`** (from `@ayepi/postgres/rate`) — an [`@ayepi/rate`](https://www.npmjs.com/package/@ayepi/rate)
  store running rate's own algorithms (weighted costs included) on rows, shared by every replica.

Every store creates and migrates its own tables (under a prefix, default `ayepi_`, in the current schema or a
`schema` you name) on construction, and refuses to start on a table of another shape.

Listening for pub/sub messages holds **one** connection per pool while anything is subscribed, so give the pool a
`max` of at least 2, or pass `listenClient: () => new pg.Client(url)` to listen outside it.

```sh
pnpm add @ayepi/postgres @ayepi/work pg zod
```

```ts
import pg from 'pg'
import { createWork } from '@ayepi/work'
import { postgresBackend } from '@ayepi/postgres'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const backend = postgresBackend(pool)
await backend.ready
const work = createWork({ work: [send] as const, ...backend })
```

## Priority, tags and holds

`postgresQueue` leases higher priority first and tags items (from the engine, or its own `classify`). Held tags
pause work without spending attempts, and items can be counted, listed and removed by tag:

```ts
await work.hold('job:42')                      // stays queued
await work.release('job:42')
await work.cancelQueued({ tags: ['job:42'] })  // queued items end 'cancelled'
await backend.queue.countBy('type:')           // { 'type:ingest': 120 }
await backend.queue.list({ order: 'next' })    // what is next in line
```

## For AI coding agents

This package ships a dense, machine-oriented reference written for **AI coding agents**:

- [`ayepi-postgres.md`](./ayepi-postgres.md)

## License

MIT
