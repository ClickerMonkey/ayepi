# @ayepi/postgres

Postgres backends for ayepi, through a [node-postgres](https://node-postgres.com) pool you create:

- **`postgresQueue`**, **`postgresStore`**, **`postgresPubSub`** (or all three as **`postgresBackend`**) — the
  [`@ayepi/work`](https://www.npmjs.com/package/@ayepi/work) ports: a leased, at-least-once queue
  (`FOR UPDATE SKIP LOCKED`) with delays, dedupe and dead letters, a key/value store with an atomic claim and
  counter, and pub/sub over `LISTEN`/`NOTIFY` that falls back to polling while it reconnects.
- **`postgresRateStore`** (from `@ayepi/postgres/rate`) — an [`@ayepi/rate`](https://www.npmjs.com/package/@ayepi/rate)
  store running rate's own algorithms (weighted costs included) on rows, shared by every replica.

Every store creates and migrates its own tables (under a prefix, default `ayepi_`) on construction.

```sh
pnpm add @ayepi/postgres pg zod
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

## For AI coding agents

This package ships a dense, machine-oriented reference written for **AI coding agents**:

- [`ayepi-postgres.md`](./ayepi-postgres.md)

## License

MIT
