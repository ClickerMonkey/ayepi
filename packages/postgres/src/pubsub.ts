/**
 * # `postgresPubSub` — the `@ayepi/work` PubSub
 *
 * Fans a message out to every subscriber in this process at once, and to every other process through the database:
 * a publish writes the message to a table and sends `NOTIFY` on the prefix's channel in the same statement. While
 * someone is subscribed, one pooled connection `LISTEN`s and delivers each notification; a message too large for a
 * notification payload, or one that arrives ahead of rows not read yet, is read from the table. If the listening
 * connection drops, the subscriber polls the table instead, reconnects with backoff, and catches up on what it missed
 * before listening again. Ids a read steps over (publishes that commit late) are re-checked until they appear, so
 * each message is delivered once. Pub/sub is best-effort for the work engine (waiters also poll the store), so a
 * message older than `retention` is dropped.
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
  /** Observe a failed listen, reconnect, poll or prune (they are retried; none fails a publish or reaches subscribers). */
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
/** At most this many skipped ids are remembered (and re-checked) at once. */
const GAPS = 1024;
/** Bodies up to this many bytes ride in the notification (Postgres caps a payload just under 8000 bytes). */
const INLINE_BYTES = 7000;
const MessageRow = z.object({ id: Int8, origin: z.string(), body: z.string() });
const MaxRow = z.object({ id: Int8 });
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
  /* rows past the cursor, up to an optional bound */
  const since = `SELECT id, origin, body FROM ${t} WHERE id > $1 AND ($2::bigint IS NULL OR id <= $2::bigint) ORDER BY id LIMIT ${READ_LIMIT}`;
  const holes = `SELECT id, origin, body FROM ${t} WHERE id = ANY($1::bigint[]) ORDER BY id`;
  const last = `SELECT coalesce(max(id), 0) AS id FROM ${t}`;
  const purge = `DELETE FROM ${t} WHERE at < ${NOW} - $2::bigint`;
  const prune = every(PRUNE_EVERY, () => pool.query(purge, [clock(), retention]), onError);

  const listeners = new Set<(message: string) => void>();
  const deliver = (message: string): void => {
    for (const l of [...listeners]) {l(message);} // copy: a listener may unsubscribe mid-dispatch
  };
  /**
   * Every id up to `cursor` has been handled, except the `gaps`: ids a read stepped over because they were not
   * committed (a publish that commits late, or one that rolled back). A gap is delivered once if its row appears (by
   * its own notification, or by a later read re-checking the gaps), and forgotten after `retention` or when more
   * than `GAPS` are open (oldest first).
   */
  let cursor = 0;
  const gaps = new Map<number, number>();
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
  const openGap = (id: number): void => {
    gaps.set(id, Date.now());
    if (gaps.size > GAPS) {gaps.delete(gaps.keys().next().value as number);} // internal cast: the map is non-empty
  };
  /** Handle one stored row: advance past it (opening gaps for skipped ids) or close its gap, then deliver it. */
  const take = (row: z.infer<typeof MessageRow>): void => {
    if (row.id > cursor) {
      for (let g = Math.max(cursor + 1, row.id - GAPS); g < row.id; g++) {openGap(g);}
      cursor = row.id;
    } else {gaps.delete(row.id);}
    if (row.origin !== origin) {deliver(row.body);} // this process delivered its own at publish
  };
  /** Re-check the open gaps, then read every row past the cursor (up to `upTo`), page by page. */
  const read = async (upTo: number | null = null): Promise<void> => {
    const stale = Date.now() - retention;
    for (const [id, at] of gaps) {if (at < stale) {gaps.delete(id);}}
    if (gaps.size > 0) {
      for (const raw of (await pool.query(holes, [[...gaps.keys()]])).rows) {take(MessageRow.parse(raw));}
    }
    for (;;) {
      const { rows } = await pool.query(since, [cursor, upTo]);
      for (const raw of rows) {take(MessageRow.parse(raw));}
      if (rows.length < READ_LIMIT) {return;}
    }
  };
  /**
   * A notification for the next id (or an open gap) carrying its body is delivered as is. Anything else — a body too
   * large to ride along, or an id past the next one (rows in between not read yet) — reads the table up to its id.
   */
  const notified = async (n: PgNotification): Promise<void> => {
    const m = PAYLOAD.exec(n.payload ?? '');
    if (!m) {return;} // not one of ours
    const id = Number(m[1]);
    const body = m[3];
    if (id <= cursor && !gaps.has(id)) {return;} // handled already
    if (body === undefined || id > cursor + 1) {return read(id);}
    take({ id, origin: m[2]!, body });
  };

  const startPolling = (): void => {
    if (pollTimer) {return;}
    pollTimer = setInterval(() => enqueue(() => read()), interval);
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
      gaps.clear();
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
