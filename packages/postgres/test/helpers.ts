import { EventEmitter } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { PgClient, PgNotification, PgPool, PgResult } from '../src/index';

/** A node-postgres Pool is a PgPool as is (checked at compile time). */
export const asPool = (pool: pg.Pool): PgPool => pool;

/** One holder at a time: PGlite is a single session, so a transaction must own it until it ends. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => next);
    return prev.then(() => release);
  }
}

/** A fault: the next query matching `match` (on the pool or any client) throws `error`. */
interface Fault { readonly match: RegExp; readonly error: Error }

export interface FakeClient extends PgClient {
  readonly emitter: EventEmitter;
  released: boolean;
}

/** A PgPool over one in-process PGlite database, with fault injection for the error paths. */
export interface LitePool extends PgPool {
  readonly db: PGlite;
  readonly clients: FakeClient[];
  /** Make the next query matching `match` throw. */
  fail(match: RegExp, error?: Error): void;
  /** Make the next `n` `connect()` calls throw. */
  failConnects(n: number): void;
  /** How many `connect()` calls have started (held, delayed or failing ones included). */
  connects: number;
  /** Hold every `connect()` (started from now on, or waiting) until the returned release is called. */
  holdConnects(): () => void;
  /** Every notification the database sent, in order. */
  readonly notifications: PgNotification[];
  /** Every query run (pool or client), in order. */
  readonly queries: { readonly text: string; readonly values?: unknown[] }[];
  close(): Promise<void>;
}

const ends = /^\s*(COMMIT|ROLLBACK)\b/i;

export async function litePool(): Promise<LitePool> {
  const db = new PGlite();
  await db.waitReady;
  const lock = new Mutex();
  const faults: Fault[] = [];
  const clients: FakeClient[] = [];
  const listening = new Map<FakeClient, Set<string>>();
  let connectFailures = 0;
  let connectGate: Promise<void> = Promise.resolve();
  const notifications: PgNotification[] = [];
  const queries: { text: string; values?: unknown[] }[] = [];
  await db.onNotification((channel, payload) => {
    notifications.push({ channel, payload });
    for (const [c, chans] of listening) {
      if (!c.released && chans.has(channel)) {c.emitter.emit('notification', { channel, payload } satisfies PgNotification);}
    }
  });
  const exec = async (text: string, values?: unknown[]): Promise<PgResult> => {
    queries.push({ text, values });
    const i = faults.findIndex((f) => f.match.test(text));
    if (i >= 0) {throw faults.splice(i, 1)[0]!.error;}
    const r = await db.query(text, values);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  };
  const pool: LitePool = {
    db,
    clients,
    fail: (match, error = new Error(`injected: ${match}`)) => void faults.push({ match, error }),
    failConnects: (n) => void (connectFailures = n),
    connects: 0,
    holdConnects() {
      let release!: () => void;
      connectGate = new Promise<void>((r) => (release = r));
      return release;
    },
    notifications,
    queries,
    async query(text, values) {
      const release = await lock.acquire();
      try {
        return await exec(text, values);
      } finally {
        release();
      }
    },
    async connect() {
      pool.connects++;
      await connectGate;
      if (connectFailures > 0) {
        connectFailures--;
        throw new Error('injected: connect');
      }
      let held: (() => void) | null = null;
      const emitter = new EventEmitter();
      const client: FakeClient = {
        emitter,
        released: false,
        async query(text, values) {
          if (client.released) {throw new Error('client released');}
          if (held) {
            try {
              return await exec(text, values);
            } finally {
              if (ends.test(text)) {
                held();
                held = null;
              }
            }
          }
          const release = await lock.acquire();
          try {
            const r = await exec(text, values);
            const listen = /^LISTEN "(.+)"$/.exec(text);
            if (listen) {listening.set(client, new Set([...(listening.get(client) ?? []), listen[1]!]));}
            if (/^\s*BEGIN\b/i.test(text)) {held = release;}
            return r;
          } finally {
            if (held !== release) {release();}
          }
        },
        release() {
          client.released = true;
          listening.delete(client);
          if (held) {
            const h = held;
            held = null;
            void db.query('ROLLBACK').finally(h);
          }
        },
        on(event: string, listener: (...args: any[]) => void) {
          emitter.on(event, listener);
          return client;
        },
      };
      clients.push(client);
      return client;
    },
    close: () => db.close(),
  };
  return pool;
}

/** A controllable clock. */
export function clock(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let t = start;
  return { now: () => t, advance: (ms) => void (t += ms) };
}

let n = 0;
/** A fresh table prefix, so tests sharing a database never see each other's rows. */
export const fresh = (): string => `t${++n}_${Math.random().toString(36).slice(2, 8)}_`;

export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {throw new Error('timed out');}
    await wait(5);
  }
}
