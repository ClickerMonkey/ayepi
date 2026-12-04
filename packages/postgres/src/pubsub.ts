/**
 * # `postgresPubSub` — the `@ayepi/work` PubSub
 *
 * Fans a message out to every subscriber in this process at once, and to every other process through the database:
 * a publish writes the message to a table and sends `NOTIFY` on the prefix's channel in the same statement. While
 * someone is subscribed, one connection `LISTEN`s and delivers each notification (shared by every pub/sub on the pool,
 * or on the `listenClient` factory); a message too large for a notification payload, or one that arrives ahead of
 * rows not read yet, is read from the table. If the listening connection drops, the subscriber polls the table
 * instead, reconnects with backoff, and catches up on what it missed.
 *
 * **Pool size.** Without `listenClient`, listening keeps one of the pool's connections for as long as anyone is
 * subscribed: a pool needs room for it beside the application's queries (`max` of at least 2), and each *separate*
 * pool listens on its own.
 *
 * Ids a read steps over (publishes that commit late) are re-checked until they appear, so
 * each message is delivered once. A listener that throws is reported to `onError` and the others still hear the
 * message. Pub/sub is best-effort for the work engine (waiters also poll the store), so a
 * message older than `retention` is dropped.
 *
 * @module
 */

import { z } from 'zod';
import type { PubSub } from '@ayepi/work';
import { every, Int8, migrate, NOW, resolveOptions, started, type PgNotification, type PgPool, type PostgresOptions, type PostgresReady } from './db';
import { dedicated, pooled, sharedListener, type ListenMember, type PgListenClient } from './listener';

/** Options for {@link postgresPubSub}. */
export interface PostgresPubSubOptions extends PostgresOptions {
  /**
   * `LISTEN` for other processes' messages (default `true`). `false` polls the table instead — for a pool behind a
   * transaction-mode connection pooler, which cannot hold a `LISTEN`.
   */
  readonly listen?: boolean;
  /**
   * Listen on a connection of its own instead of one of the pool's: returns an unconnected client (it is connected,
   * and replaced after a failure, here), such as `() => new pg.Client(connectionString)`. Pass the **same function**
   * to every pub/sub that should share the connection.
   */
  readonly listenClient?: () => PgListenClient;
  /** How often to poll the table when not listening, or while the listening connection is down (ms, default 250). */
  readonly poll?: number;
  /** Keep published messages this long for pollers and catch-up (ms, default 60 000). */
  readonly retention?: number;
  /** Longest wait between reconnect attempts of the listening connection (ms, default 5 000; the first is 100). */
  readonly maxBackoff?: number;
  /** Observe a failed listen, reconnect, poll or prune (they are retried; none fails a publish), and a listener that threw. */
  readonly onError?: (err: unknown) => void;
}

/** A {@link PubSub} that can stop listening, plus the migration it waits for. */
export interface PostgresPubSub extends PubSub, PostgresReady {
  publish(message: string): Promise<void>;
  /**
   * Settles once the current subscribers receive other processes' messages (listening, or polling from a known
   * position): anything published after that reaches them. Resolved while nobody is subscribed; rejects when the
   * migration failed.
   */
  readonly listening: Promise<void>;
  /** Stop listening and polling and drop every subscriber. */
  close(): void;
}

const POLL = 250;
const RETENTION = 60_000;
const PRUNE_EVERY = 100;
const MAX_BACKOFF = 5_000;
const READ_LIMIT = 500;
/** At most this many skipped ids are remembered (and re-checked) at once. */
const GAPS = 1024;
/** Bodies up to this many bytes ride in the notification (Postgres caps a payload just under 8000 bytes). */
const INLINE_BYTES = 7000;
const MessageRow = z.object({ id: Int8, origin: z.string(), body: z.string() });
const MaxRow = z.object({ id: Int8 });
/** Postgres names, channels included, stop at this many bytes. */
const NAME_BYTES = 63;
/** `<id>:<origin>` or `<id>:<origin>:<body>`. */
const PAYLOAD = /^(\d+):([0-9a-f-]+)(?::([\s\S]*))?$/;

/** A channel for a scoped table name: the name itself, shortened with a hash when too long for Postgres. */
function channelFor(name: string): string {
  if (name.length <= NAME_BYTES) {return name;}
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < name.length; i++) {hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);}
  return `${name.slice(0, NAME_BYTES - 9)}_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** Create the `@ayepi/work` {@link PubSub} on `pool` (table `<prefix>pubsub`, channel `<prefix>pubsub`). */
export function postgresPubSub(pool: PgPool, opts: PostgresPubSubOptions = {}): PostgresPubSub {
  const { prefix, schema, scope, clock, table } = resolveOptions(opts);
  const t = table('pubsub');
  const channel = channelFor(`${scope}pubsub`);
  const listen = opts.listen ?? true;
  const interval = opts.poll ?? POLL;
  const retention = opts.retention ?? RETENTION;
  const maxBackoff = opts.maxBackoff ?? MAX_BACKOFF;
  const onError = (err: unknown): void => {
    try {
      opts.onError?.(err);
    } catch {
      /* reporting must never disturb delivery */
    }
  };
  const origin = crypto.randomUUID();
  const ready = started(() => migrate(pool, prefix, 'pubsub', [[
    `CREATE TABLE IF NOT EXISTS ${t} (id bigserial PRIMARY KEY, origin text NOT NULL, body text NOT NULL, at bigint NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS ${prefix}pubsub_at ON ${t} (at)`,
  ]], { schema, tables: { [t]: { id: 'bigint', origin: 'text', body: 'text', at: 'bigint' } } }));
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
    for (const l of [...listeners]) { // copy: a listener may unsubscribe mid-dispatch
      try {
        l(message);
      } catch (err) {
        onError(err);
      }
    }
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
  /** Counts subscriptions from nobody, so a start that was stopped does nothing when it resumes. */
  let session = 0;
  let leave: (() => void) | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let startTimer: ReturnType<typeof setTimeout> | null = null;
  let listening: Promise<void> = Promise.resolve();
  let settle: (failure?: Promise<void>) => void = () => {};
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
  const source: object = opts.listenClient ?? pool;
  const listener = sharedListener(source, opts.listenClient ? dedicated(opts.listenClient) : pooled(pool));
  const member: ListenMember = {
    channel,
    maxBackoff,
    notify: (n) => enqueue(() => notified(n)),
    up() {
      stopPolling();
      enqueue(() => read().finally(() => settle())); // catch up on what was published while not listening
    },
    down() {
      startPolling();
      settle();
    },
    error: onError,
  };
  /** Take the starting position, then listen or poll; a failed read of the position is retried. */
  const begin = (mine: number): void => {
    enqueue(async () => {
      const current = (): boolean => active && mine === session;
      if (!current()) {return;}
      try {
        await ready;
      } catch (err) {
        settle(ready); // never going to receive
        throw err;
      }
      let at: number;
      try {
        at = MaxRow.parse((await pool.query(last)).rows[0]).id; // only messages published while someone listens
      } catch (err) {
        if (current()) {
          startTimer = setTimeout(() => begin(mine), interval);
          startTimer.unref?.();
        }
        throw err;
      }
      if (!current()) {return;}
      gaps.clear();
      cursor = at;
      if (listen) {leave = listener.join(member);}
      else {
        startPolling();
        settle();
      }
    });
  };
  const start = (): void => {
    active = true;
    listening = new Promise<void>((resolve) => (settle = resolve));
    listening.catch(() => {});
    begin(++session);
  };
  const stop = (): void => {
    active = false;
    leave?.();
    leave = null;
    stopPolling();
    if (startTimer) {clearTimeout(startTimer);}
    startTimer = null;
    settle();
  };

  return {
    ready,
    get listening() {
      return listening;
    },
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
