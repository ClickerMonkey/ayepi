import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { migrate, postgresBackend, postgresPubSub, postgresQueue, postgresStore, PostgresTableError, type PgListenClient, type PgPool } from '../src/index';
import { postgresRateStore } from '../src/rate';
import { asPool, fresh, litePool, until, wait, type LitePool } from './helpers';
import pg from 'pg';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

describe('schema option', () => {
  it('keeps every table and the migrations table in the schema', async () => {
    const prefix = fresh();
    const backend = postgresBackend(pool, { prefix, schema: 'Infra' });
    const rate = postgresRateStore(pool, { prefix, schema: 'infra', sweepEvery: 1 });
    await Promise.all([backend.ready, rate.ready]);
    await backend.queue.push('a', { tags: ['t'] });
    await backend.store.set('k', 'v');
    await rate.consume('k', { limit: 5, window: 1000, algorithm: 'fixed-window', countRejected: false }, 1, 1);
    await rate.reset('k');
    expect(await backend.queue.size()).toBe(1);
    const { rows } = await pool.query('SELECT table_schema FROM information_schema.tables WHERE starts_with(table_name, $1)', [prefix.toLowerCase()]);
    expect(rows.length).toBeGreaterThanOrEqual(7);
    expect(new Set(rows.map((r) => (r as { table_schema: string }).table_schema))).toEqual(new Set(['infra']));
    const heard: string[] = [];
    const other = postgresPubSub(pool, { prefix, schema: 'infra' });
    const off = other.subscribe((m) => heard.push(m));
    await other.listening;
    await backend.pubsub.publish('hi');
    await until(() => heard.length === 1);
    off();
  });

  it('two schemas with one prefix are separate, and an existing schema is only used', async () => {
    const prefix = fresh();
    await pool.query('CREATE SCHEMA IF NOT EXISTS one');
    const a = postgresStore(pool, { prefix, schema: 'one' });
    const b = postgresStore(pool, { prefix, schema: 'two' });
    await a.set('k', 'a');
    expect(await b.get('k')).toBeUndefined();
  });

  it('shortens a channel too long for Postgres', async () => {
    const schema = 's'.repeat(60);
    const prefix = fresh();
    const a = postgresPubSub(pool, { prefix, schema });
    const b = postgresPubSub(pool, { prefix, schema });
    const heard: string[] = [];
    b.subscribe((m) => heard.push(m));
    await b.listening;
    await a.publish('long');
    await until(() => heard.length === 1);
    b.close();
  });

  it('validates the schema name', () => {
    expect(() => postgresStore(pool, { schema: 'a"b' })).toThrow('schema name');
  });
});

describe('table checks', () => {
  it('rejects ready for a table of another shape, naming what differs, and records no version', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}kv (key text PRIMARY KEY, value text NOT NULL, expires_at timestamptz, extra text NOT NULL)`);
    const store = postgresStore(pool, { prefix });
    const err: unknown = await store.ready.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostgresTableError);
    expect(String(err)).toContain('column "expires_at" is timestamp with time zone, expected bigint');
    expect(String(err)).toContain('column "extra" is NOT NULL without a default');
    await expect(pool.query(`SELECT * FROM ${prefix}migrations`)).rejects.toThrow();
  });

  it('names the mismatch when a step itself fails on the foreign table', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}queue (id bigserial PRIMARY KEY, body text)`);
    const err: unknown = await postgresQueue(pool, { prefix }).ready.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PostgresTableError);
    expect(String(err)).toContain('column "name" is missing');
    expect((err as Error).cause).toBeInstanceOf(Error);
  });

  it('checks again on later starts, accepts extra columns that fill themselves, and passes other failures on', async () => {
    const prefix = fresh();
    await postgresStore(pool, { prefix }).ready;
    await pool.query(`ALTER TABLE ${prefix}kv ADD COLUMN note text, ADD COLUMN made timestamptz NOT NULL DEFAULT now()`);
    await postgresStore(pool, { prefix }).ready;
    await pool.query(`ALTER TABLE ${prefix}kv DROP COLUMN value`);
    await expect(postgresStore(pool, { prefix }).ready).rejects.toThrow('column "value" is missing');
    await expect(migrate(pool, fresh(), 'x', [['SELECT nope']])).rejects.toThrow('nope');
    pool.fail(/pg_attribute/, new Error('catalog away'));
    await expect(migrate(pool, fresh(), 'x', [['SELECT 1']])).rejects.toThrow('catalog away');
    pool.fail(/SELECT 42/, new Error('step failed'));
    pool.fail(/pg_attribute/, new Error('catalog away'));
    await expect(migrate(pool, fresh(), 'x', [['SELECT 42']])).rejects.toThrow('step failed');
  });
});

describe('listening', () => {
  it('a message published once listening settles is heard', async () => {
    const prefix = fresh();
    const a = postgresPubSub(pool, { prefix });
    const b = postgresPubSub(pool, { prefix });
    await Promise.all([a.ready, b.ready]);
    await a.listening; // nobody subscribed: settled
    for (let i = 0; i < 5; i++) {
      const heard: string[] = [];
      const off = a.subscribe((m) => heard.push(m));
      await a.listening;
      await b.publish(`m${i}`);
      await until(() => heard.length === 1);
      off();
    }
  });

  it('settles when polling, when the connect fails and when closed first; rejects when the migration failed', async () => {
    const polling = postgresPubSub(pool, { prefix: fresh(), listen: false });
    polling.subscribe(() => {});
    await polling.listening;
    polling.close();

    const prefix = fresh();
    const down = postgresPubSub(pool, { prefix, poll: 10 });
    await down.ready;
    pool.failConnects(1);
    const heard: string[] = [];
    down.subscribe((m) => heard.push(m));
    await down.listening; // polling meanwhile
    await postgresPubSub(pool, { prefix }).publish('polled');
    await until(() => heard.length === 1);
    down.close();

    const closed = postgresPubSub(pool, { prefix: fresh() });
    closed.subscribe(() => {});
    const waiting = closed.listening;
    closed.close();
    await waiting;

    const bad = fresh();
    await pool.query(`CREATE TABLE ${bad}pubsub (id text)`);
    const broken = postgresPubSub(pool, { prefix: bad });
    broken.subscribe(() => {});
    await expect(broken.listening).rejects.toThrow('pubsub');
    broken.close();
  });

  it('retries reading the starting position', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix, poll: 10, onError: (e) => errors.push(e) });
    await ps.ready;
    pool.fail(/coalesce\(max\(id\)/);
    ps.subscribe(() => {});
    await ps.listening;
    expect(errors).toHaveLength(1);
    ps.close();
    pool.fail(/coalesce\(max\(id\)/);
    ps.subscribe(() => {});
    await until(() => errors.length === 2);
    ps.close(); // the retry is cancelled
    await wait(30);
    expect(errors).toHaveLength(2);
    /* closed while the read is failing: no retry is scheduled */
    let failRead: ((e: Error) => void) | undefined;
    const slow: PgPool = {
      connect: () => pool.connect(),
      query: (text, values) => (/coalesce\(max\(id\)/.test(text) ? new Promise((_r, reject) => (failRead = reject)) : pool.query(text, values)),
    };
    const closing = postgresPubSub(slow, { prefix, poll: 10, onError: (e) => errors.push(e) });
    closing.subscribe(() => {});
    await until(() => failRead !== undefined);
    closing.close();
    failRead!(new Error('too late'));
    await wait(30);
    expect(errors).toHaveLength(3);
    postgresPubSub(pool, { prefix }).close(); // never subscribed
    let answer: (() => void) | undefined;
    const held: PgPool = {
      connect: () => pool.connect(),
      query: (text, values) =>
        /coalesce\(max\(id\)/.test(text) ? new Promise((resolve) => (answer = () => resolve(pool.query(text, values)))) : pool.query(text, values),
    };
    const late = postgresPubSub(held, { prefix });
    await late.ready;
    late.subscribe(() => {});
    await until(() => answer !== undefined);
    const before = pool.clients.length;
    late.close(); // closed before the position is read: it never listens
    answer!();
    await wait(30);
    expect(pool.clients.length).toBe(before);
  });
});

describe('listener isolation', () => {
  it('a listener that throws does not fail publish or starve the others, here or remotely', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const a = postgresPubSub(pool, { prefix, onError: (e) => errors.push(e) });
    const b = postgresPubSub(pool, { prefix, onError: () => { throw new Error('reporting failed too'); } });
    const heard: string[] = [];
    for (const ps of [a, b]) {
      ps.subscribe(() => {
        throw new Error('bad listener');
      });
      ps.subscribe((m) => heard.push(m));
    }
    await Promise.all([a.listening, b.listening]);
    await a.publish('m');
    await until(() => heard.length === 2);
    expect(errors).toHaveLength(1);
    a.close();
    b.close();
  });
});

describe('the shared connection', () => {
  const live = (): number => pool.clients.filter((c) => !c.released).length;

  it('any number of pub/subs on a pool hold one connection, unlistening channels as they leave', async () => {
    const subs = [fresh(), fresh(), fresh()].map((prefix) => postgresPubSub(pool, { prefix }));
    const offs = subs.map((s) => s.subscribe(() => {}));
    await Promise.all(subs.map((s) => s.listening));
    expect(live()).toBe(1);
    const before = pool.queries.length;
    offs[0]!();
    await until(() => pool.queries.slice(before).some((q) => q.text.startsWith('UNLISTEN')));
    pool.fail(/^UNLISTEN/);
    offs[1]!(); // a failed UNLISTEN drops the connection, and the rest listen on a new one
    const heard: string[] = [];
    subs[2]!.subscribe((m) => heard.push(m));
    await until(() => pool.clients.filter((c) => !c.released).length === 1);
    await wait(150);
    await postgresPubSub(pool, { prefix: 'unused_' }).publish('x');
    subs[2]!.close();
    expect(live()).toBe(0);
  });

  it('a subscriber arriving while the connection is down polls until it is back', async () => {
    const first = postgresPubSub(pool, { prefix: fresh(), poll: 10 });
    const prefix = fresh();
    const late = postgresPubSub(pool, { prefix, poll: 10 });
    const publisher = postgresPubSub(pool, { prefix });
    await Promise.all([first.ready, late.ready, publisher.ready]);
    pool.failConnects(2);
    first.subscribe(() => {});
    await first.listening;
    const heard: string[] = [];
    late.subscribe((m) => heard.push(m));
    await late.listening;
    await publisher.publish('while-down');
    await until(() => heard.length === 1);
    await until(() => live() === 1);
    first.close();
    late.close();
    expect(live()).toBe(0);
  });
});

describe('listenClient', () => {
  /** A stand-alone client backed by a pool client. */
  function factory(opts: { failConnect?: boolean } = {}) {
    const made: { ended: boolean; emit(event: string, arg?: unknown): void }[] = [];
    const make = (): PgListenClient => {
      let inner: Awaited<ReturnType<LitePool['connect']>>;
      const handlers: [string, (...a: any[]) => void][] = [];
      const state = { ended: false, emit: (event: string, arg?: unknown) => handlers.filter((h) => h[0] === event).forEach((h) => h[1](arg)) };
      made.push(state);
      return {
        async connect() {
          if (opts.failConnect && made.length === 1) {throw new Error('refused');}
          inner = await pool.connect();
          for (const [event, h] of handlers) {inner.on(event as 'end', h);}
        },
        query: (text, values) => inner.query(text, values),
        on(event: string, h: (...a: any[]) => void) {
          handlers.push([event, h]);
          inner?.on(event as 'end', h);
          return this;
        },
        end() {
          state.ended = true;
          inner?.release();
          return made.length > 1 ? Promise.resolve() : Promise.reject(new Error('already gone'));
        },
      };
    };
    return { make, made };
  }

  it('listens on its own client, shared by every pub/sub given the factory', async () => {
    const { make, made } = factory();
    const prefix = fresh();
    const a = postgresPubSub(pool, { prefix, listenClient: make });
    const b = postgresPubSub(pool, { prefix: fresh(), listenClient: make });
    const heard: string[] = [];
    a.subscribe((m) => heard.push(m));
    b.subscribe(() => {});
    await Promise.all([a.listening, b.listening]);
    expect(made).toHaveLength(1);
    await postgresPubSub(pool, { prefix }).publish('x');
    await until(() => heard.length === 1);
    a.close();
    b.close();
    expect(made[0]!.ended).toBe(true);
  });

  it('replaces a client that fails to connect', async () => {
    const { make, made } = factory({ failConnect: true });
    const errors: unknown[] = [];
    const ps = postgresPubSub(pool, { prefix: fresh(), listenClient: make, poll: 10, onError: (e) => errors.push(e) });
    ps.subscribe(() => {});
    await until(() => made.length === 2);
    await wait(30);
    made[0]!.emit('error', new Error('late'));
    expect(made[0]!.ended).toBe(true);
    expect(String(errors[0])).toContain('refused');
    ps.close();
  });

  it('a pg Client is a PgListenClient as is', () => {
    const make: () => PgListenClient = () => new pg.Client();
    expect(typeof make).toBe('function');
    expect(asPool).toBeTypeOf('function');
  });
});

describe('queue edits, orders, dead letters and transactions', () => {
  const ready = async (opts: { priority?: boolean } = {}) => {
    let t = 1000;
    const q = postgresQueue(pool, { prefix: fresh(), now: () => t, ...opts });
    await q.ready;
    return { q, advance: (n: number) => void (t += n) };
  };

  it('pages in each order and filters by priority and visibility time', async () => {
    const { q, advance } = await ready();
    await q.push('a', { delay: 50 });
    advance(1);
    await q.push('b', { priority: 2.5, delay: 90 });
    advance(1);
    await q.push('c');
    await q.push('d', { priority: 2.5 });
    const all = async (order: 'id' | 'next' | 'visibleAt'): Promise<string[]> => {
      const out: string[] = [];
      let after: string | undefined;
      for (;;) {
        const [item] = await q.list({ order, after, limit: 1, bodies: true });
        if (!item) {return out;}
        out.push(item.body!);
        after = item.cursor;
      }
    };
    expect(await all('id')).toEqual(['a', 'b', 'c', 'd']);
    expect(await all('next')).toEqual(['d', 'b', 'c', 'a']);
    expect(await all('visibleAt')).toEqual(['c', 'd', 'a', 'b']);
    expect((await q.list()).map((i) => i.createdAt)).toEqual([1000, 1001, 1002, 1002]);
    expect(await q.count({ minPriority: 1 })).toBe(2);
    expect(await q.count({ maxPriority: 1 })).toBe(2);
    expect(await q.count({ visibleAfter: 1002.5 })).toBe(2);
    expect(await q.count({ visibleBefore: 1049.5 })).toBe(2);
  });

  it('updates an item no worker holds', async () => {
    const { q } = await ready();
    await q.push('a');
    await q.push('b');
    const [one, two] = await q.list();
    await q.pop(1, 1000);
    expect(await q.update(one!.id, { body: 'x' })).toBe(false);
    expect(await q.update('nope', {})).toBe(false);
    expect(await q.update(two!.id, { body: 'B', tags: ['n', 'n'], priority: 4 })).toBe(true);
    expect(await q.update(two!.id, {})).toBe(true);
    expect((await q.list({ bodies: true }))[1]).toMatchObject({ body: 'B', tags: ['n'], priority: 4 });
    const plain = await ready({ priority: false });
    await plain.q.push('a');
    const [item] = await plain.q.list();
    await plain.q.update(item!.id, { priority: 9 });
    expect((await plain.q.list())[0]!.priority).toBe(0);
  });

  it('pages and counts dead letters', async () => {
    const { q } = await ready();
    for (const b of ['a', 'b', 'c']) {await q.deadLetter(b, 'x');}
    const first = await q.dead({ limit: 2 });
    expect(first.map((d) => d.body)).toEqual(['a', 'b']);
    expect((await q.dead({ after: first[1]!.id })).map((d) => d.body)).toEqual(['c']);
    expect(await q.deadCount()).toBe(3);
    await expect(q.dead({ after: 'x' })).rejects.toThrow('dead-letter cursor');
  });

  it('hold, release, remove, update and push join a given client', async () => {
    const { q } = await ready();
    await q.push('a', { tags: ['t'] });
    const client = await pool.connect();
    await client.query('BEGIN');
    await q.push('b', { tags: ['u'] }, client);
    await q.hold('t', 'why', client);
    const [item] = [(await client.query('SELECT 1')).rows[0]];
    expect(item).toBeDefined();
    expect(await q.update('1', { body: 'A' }, client)).toBe(true);
    expect((await q.remove({ tags: ['t'] }, client)).map((i) => i.body)).toEqual(['A']);
    await q.release('t', client);
    await client.query('ROLLBACK');
    client.release();
    expect((await q.list({ bodies: true })).map((i) => i.body)).toEqual(['a']);
    expect(await q.holds()).toEqual([]);
  });
});

describe('store prefixes', () => {
  it('lists live keys in byte order by page and deletes a prefix', async () => {
    let t = 1000;
    const s = postgresStore(pool, { prefix: fresh(), now: () => t });
    for (const k of ['p:b', 'p:a', 'p:%', 'p:B', 'q:a', 'p']) {await s.set(k, 'v');}
    await s.set('p:gone', 'v', 5);
    t += 10;
    expect(await s.keys('p:')).toEqual(['p:%', 'p:B', 'p:a', 'p:b']);
    expect(await s.keys('p:', { limit: 2, after: 'p:B' })).toEqual(['p:a', 'p:b']);
    expect(await s.deletePrefix('p:')).toBe(5);
    expect(await s.keys('')).toEqual(['p', 'q:a']);
    expect(await s.keys('\u{10ffff}')).toEqual([]);
    await expect(s.deletePrefix('')).rejects.toThrow('non-empty');
  });

  it('reads keys by the database clock', async () => {
    const s = postgresStore(pool, { prefix: fresh() });
    await s.set('k', 'v', 60_000);
    expect(await s.keys('k')).toEqual(['k']);
  });
});
