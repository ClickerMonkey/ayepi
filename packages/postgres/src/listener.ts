/**
 * # The shared listening connection
 *
 * Every pub/sub given the same pool (or the same `listenClient` factory) listens on **one** connection, each on its
 * own channel, so listening costs a process one connection however many pub/subs it has. The connection is open while
 * someone is subscribed; when it fails, every member is told to poll while it reconnects with backoff.
 *
 * @module
 */

import type { PgNotification, PgPool, PgQueryable } from './db';

/** A connection of its own to `LISTEN` on, outside any pool: a `pg` `Client` is one. */
export interface PgListenClient extends PgQueryable {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  on(event: 'notification', listener: (message: PgNotification) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}

/** The listening connection as the listener drives it. */
export interface ListenConnection extends PgQueryable {
  on(event: 'notification', listener: (message: PgNotification) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  /** Close the connection (its handlers stay attached, so it is never reused). */
  close(): void;
}

/** One pub/sub's place on the shared connection. */
export interface ListenMember {
  readonly channel: string;
  /** Longest wait between reconnect attempts this member accepts (ms). */
  readonly maxBackoff: number;
  /** A notification on its channel. */
  notify(message: PgNotification): void;
  /** Its channel is being listened on. */
  up(): void;
  /** There is no listening connection: find messages another way until `up`. */
  down(): void;
  /** A connect or `LISTEN` failed. */
  error(err: unknown): void;
}

/** A listening connection shared by its members. */
export interface Listener {
  /** Listen on the member's channel; returns the function that leaves. */
  join(member: ListenMember): () => void;
}

const MIN_BACKOFF = 100;

/** A connection checked out of `pool`. */
export const pooled = (pool: PgPool) => async (): Promise<ListenConnection> => {
  const c = await pool.connect();
  return { query: (text, values) => c.query(text, values), on: c.on.bind(c), close: () => c.release(true) };
};

/** A client of its own from `make`, connected here. */
export const dedicated = (make: () => PgListenClient) => async (): Promise<ListenConnection> => {
  const c = make();
  const close = (): void => void c.end().catch(() => {});
  c.on('error', () => {}); // a failure while connecting rejects connect(); an unheard 'error' would crash the process
  try {
    await c.connect();
  } catch (err) {
    close();
    throw err;
  }
  return { query: (text, values) => c.query(text, values), on: c.on.bind(c), close };
};

const listeners = new WeakMap<object, Listener>();

/** The listener of `source` (a pool or a client factory), created on first use. */
export function sharedListener(source: object, open: () => Promise<ListenConnection>): Listener {
  let found = listeners.get(source);
  if (!found) {
    found = createListener(open);
    listeners.set(source, found);
  }
  return found;
}

function createListener(open: () => Promise<ListenConnection>): Listener {
  const members = new Set<ListenMember>();
  /** Members told `up` on the current connection. */
  const listening = new Set<ListenMember>();
  const channels = new Set<string>();
  let connection: ListenConnection | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let backoff = MIN_BACKOFF;
  /** Connects, `LISTEN`s and `UNLISTEN`s run one at a time on this chain. */
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (step: () => Promise<void>): void => {
    chain = chain.then(step).catch((err: unknown) => {
      for (const m of members) {m.error(err);}
    });
  };

  const reconnectLater = (): void => {
    for (const m of members) {m.down();}
    const longest = Math.min(...[...members].map((m) => m.maxBackoff));
    retry = setTimeout(() => {
      retry = null;
      enqueue(sync);
    }, backoff);
    retry.unref?.();
    backoff = Math.min(backoff * 2, longest);
  };
  const forget = (): ListenConnection | null => {
    const c = connection;
    connection = null;
    channels.clear();
    listening.clear();
    return c;
  };
  /** The connection `c` failed. */
  const lost = (c: ListenConnection): void => {
    if (connection !== c) {return;}
    forget()?.close();
    reconnectLater();
  };

  /** Connect if there is no connection, and listen for every member not listening yet. */
  async function sync(): Promise<void> {
    if (members.size === 0 || retry) {return;}
    if (!connection) {
      const asked = [...members];
      let c: ListenConnection;
      try {
        c = await open();
      } catch (err) {
        if (members.size > 0) {reconnectLater();}
        for (const m of new Set([...asked, ...members])) {m.error(err);} // those who asked hear of it, gone or not
        return;
      }
      if (members.size === 0) {return c.close();}
      c.on('notification', (n) => {
        if (connection !== c) {return;}
        for (const m of members) {
          if (m.channel === n.channel) {m.notify(n);}
        }
      });
      c.on('error', () => lost(c));
      c.on('end', () => lost(c));
      connection = c;
    }
    const c = connection;
    for (const m of [...members]) {
      if (listening.has(m)) {continue;}
      if (!channels.has(m.channel)) {
        try {
          await c.query(`LISTEN "${m.channel}"`);
        } catch (err) {
          if (connection !== c) {return;} // closed meanwhile
          lost(c);
          throw err;
        }
        if (connection !== c) {return;}
        channels.add(m.channel);
      }
      if (members.has(m)) {
        listening.add(m);
        m.up();
      }
    }
    backoff = MIN_BACKOFF;
  }

  /** Stop listening on a channel no member is on. */
  async function unlisten(channel: string): Promise<void> {
    const c = connection;
    if (!c || !channels.has(channel) || [...members].some((m) => m.channel === channel)) {return;}
    channels.delete(channel);
    try {
      await c.query(`UNLISTEN "${channel}"`);
    } catch (err) {
      if (connection !== c) {return;}
      lost(c);
      throw err;
    }
  }

  return {
    join(member) {
      members.add(member);
      if (retry) {member.down();}
      else {enqueue(sync);}
      return () => {
        if (!members.delete(member)) {return;}
        listening.delete(member);
        if (members.size > 0) {return enqueue(() => unlisten(member.channel));}
        if (retry) {clearTimeout(retry);}
        retry = null;
        backoff = MIN_BACKOFF;
        forget()?.close();
      };
    },
  };
}
