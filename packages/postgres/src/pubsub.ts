/**
 * # `postgresPubSub` — the `@ayepi/work` PubSub
 *
 * Fans a message out to every subscriber in this process at once, and to every other process through the database:
 * a publish writes the message to a table and sends `NOTIFY` on the prefix's channel in the same statement. While
 * someone is subscribed, one pooled connection `LISTEN`s and delivers each notification; a message too large for a
 * notification payload is read back from the table by id. If the listening connection drops, the subscriber polls
 * the table instead, reconnects with backoff, and catches up on what it missed before listening again. Pub/sub is
 * best-effort for the work engine (waiters also poll the store), so a message older than `retention` is dropped.
 *
 * @module
 */

import { z } from 'zod';
import type { PubSub } from '@ayepi/work';
import { every, Int8, migrate, NOW, resolveOptions, started, type PgClient, type PgNotification, type PgPool, type PostgresOptions, type PostgresReady } from './db';

/** Options for {@link postgresPubSub}. */
export interface PostgresPubSubOptions extends PostgresOptions {
  /**
   * `LISTEN` for other processes' messages (default `true`). `false` polls the table instead — for a pool behind a
   * transaction-mode connection pooler, which cannot hold a `LISTEN`.
   */
  readonly listen?: boolean;
  /** How often to poll the table when not listening, or while the listening connection is down (ms, default 250). */
  readonly poll?: number;
  /** Keep published messages this long for pollers and catch-up (ms, default 60 000). */
  readonly retention?: number;
  /** Longest wait between reconnect attempts of the listening connection (ms, default 5 000; the first is 100). */
  readonly maxBackoff?: number;
  /** Observe a failed listen, reconnect or poll (they are retried; nothing is thrown to subscribers). */
  readonly onError?: (err: unknown) => void;
}

/** A {@link PubSub} that can stop listening, plus the migration it waits for. */
export interface PostgresPubSub extends PubSub, PostgresReady {
  publish(message: string): Promise<void>;
  /** Stop listening and polling and drop every subscriber. */
  close(): void;
}

const POLL = 250;
const RETENTION = 60_000;
const PRUNE_EVERY = 100;
const MIN_BACKOFF = 100;
const MAX_BACKOFF = 5_000;
const READ_LIMIT = 500;
const SEEN = 1024;
/** Bodies up to this many bytes ride in the notification (Postgres caps a payload just under 8000 bytes). */
const INLINE_BYTES = 7000;
const MessageRow = z.object({ id: Int8, origin: z.string(), body: z.string() });
const MaxRow = z.object({ id: Int8 });
const BodyRow = z.object({ body: z.string() });
/** `<id>:<origin>` or `<id>:<origin>:<body>`. */
const PAYLOAD = /^(\d+):([0-9a-f-]+)(?::([\s\S]*))?$/;

/** Create the `@ayepi/work` {@link PubSub} on `pool` (table `<prefix>pubsub`, channel `<prefix>pubsub`). */
export function postgresPubSub(pool: PgPool, opts: PostgresPubSubOptions = {}): PostgresPubSub {
  const { prefix, clock } = resolveOptions(opts);
  const t = `${prefix}pubsub`;
  const channel = t;
  const listen = opts.listen ?? true;
  const interval = opts.poll ?? POLL;
  const retention = opts.retention ?? RETENTION;
  const maxBackoff = opts.maxBackoff ?? MAX_BACKOFF;
  const onError = opts.onError ?? (() => {});
  const origin = crypto.randomUUID();
  const ready = started(() => migrate(pool, prefix, 'pubsub', [[
    `CREATE TABLE IF NOT EXISTS ${t} (id bigserial PRIMARY KEY, origin text NOT NULL, body text NOT NULL, at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${t}_at ON ${t} (at)`,
  ]]));
  const insert = `WITH m AS (INSERT INTO ${t} (origin, body, at) VALUES ($2::text, $3::text, ${NOW}) RETURNING id)
    SELECT pg_notify($4, m.id::text || ':' || $2::text || CASE WHEN octet_length($3::text) <= ${INLINE_BYTES} THEN ':' || $3::text ELSE '' END) FROM m`;
  const since = `SELECT id, origin, body FROM ${t} WHERE id > $1 ORDER BY id LIMIT ${READ_LIMIT}`;
  const one = `SELECT body FROM ${t} WHERE id = $1`;
  const last = `SELECT coalesce(max(id), 0) AS id FROM ${t}`;
  const purge = `DELETE FROM ${t} WHERE at < ${NOW} - $2::bigint`;
  const prune = every(PRUNE_EVERY, () => pool.query(purge, [clock(), retention]));

  const listeners = new Set<(message: string) => void>();
  const deliver = (message: string): void => {
    for (const l of [...listeners]) {l(message);} // copy: a listener may unsubscribe mid-dispatch
  };
  /** Ids already delivered (or skipped), so a message read by a poll and then notified is delivered once. */
  const seen = new Set<number>();
  const remember = (id: number): void => {
    seen.add(id);
    if (seen.size > SEEN) {seen.delete(seen.values().next().value as number);} // internal cast: the set is non-empty
  };
  /** Whether a notified id is undelivered (a catch-up read may have delivered it first), remembering it. */
  const fresh = (id: number): boolean => {
    if (seen.has(id)) {return false;}
    remember(id);
    return true;
  };
  let cursor = 0;
  let active = false;
  let client: PgClient | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let backoff = MIN_BACKOFF;
  /** Every read and notification runs in order on this chain. */
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (step: () => Promise<void>): void => {
    chain = chain.then(step).catch(onError);
  };

  /** Deliver every stored message newer than the cursor that this process has not delivered. */
  const read = async (): Promise<void> => {
    for (const raw of (await pool.query(since, [cursor])).rows) {
      const row = MessageRow.parse(raw);
      cursor = row.id;
      remember(row.id);
      if (row.origin !== origin) {deliver(row.body);} // this process delivered its own already
    }
  };
  const notified = async (n: PgNotification): Promise<void> => {
    const m = PAYLOAD.exec(n.payload ?? '');
    if (!m) {return;} // not one of ours
    const id = Number(m[1]);
    cursor = Math.max(cursor, id);
    if (!fresh(id) || m[2] === origin) {return;}
    if (m[3] !== undefined) {return deliver(m[3]);}
    const row = BodyRow.safeParse((await pool.query(one, [id])).rows[0]); // too large to ride along: read it back
    if (row.success) {deliver(row.data.body);}
  };

  const startPolling = (): void => {
    if (pollTimer) {return;}
    pollTimer = setInterval(() => enqueue(read), interval);
    pollTimer.unref?.();
  };
  const stopPolling = (): void => {
    if (pollTimer) {clearInterval(pollTimer);}
    pollTimer = null;
  };
  const scheduleReconnect = (): void => {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      enqueue(connect);
    }, backoff);
    retryTimer.unref?.();
    backoff = Math.min(backoff * 2, maxBackoff);
  };
  /** The listening connection failed: poll until a reconnect succeeds. */
  const drop = (c: PgClient): void => {
    if (client !== c) {return;}
    client = null;
    c.release(true);
    startPolling();
    scheduleReconnect();
  };
  async function connect(): Promise<void> {
    if (!active || client) {return;}
    let c: PgClient;
    try {
      c = await pool.connect();
    } catch (err) {
      if (active) {
        startPolling();
        scheduleReconnect();
      }
      throw err;
    }
    if (!active) {return c.release(true);}
    c.on('notification', (n) => {
      if (client === c && n.channel === channel) {enqueue(() => notified(n));}
    });
    c.on('error', () => drop(c));
    c.on('end', () => drop(c));
    client = c;
    try {
      await c.query(`LISTEN "${channel}"`);
    } catch (err) {
      drop(c);
      throw err;
    }
    stopPolling();
    backoff = MIN_BACKOFF;
    await read(); // catch up on what was published while nobody listened
  }
  const start = (): void => {
    active = true;
    enqueue(async () => {
      await ready;
      cursor = MaxRow.parse((await pool.query(last)).rows[0]).id; // only messages published while someone listens
    });
    if (listen) {enqueue(connect);}
    else {startPolling();}
  };
  const stop = (): void => {
    active = false;
    stopPolling();
    if (retryTimer) {clearTimeout(retryTimer);}
    retryTimer = null;
    backoff = MIN_BACKOFF;
    const c = client;
    client = null;
    c?.release(true); // its listeners stay on the connection, so it is closed rather than pooled
  };

  return {
    ready,
    async publish(message) {
      await ready;
      await prune();
      await pool.query(insert, [clock(), origin, message, channel]);
      deliver(message);
    },
    subscribe(l) {
      listeners.add(l);
      if (!active) {start();}
      return () => {
        listeners.delete(l);
        if (listeners.size === 0 && active) {stop();}
      };
    },
    close() {
      listeners.clear();
      stop();
    },
  };
}
