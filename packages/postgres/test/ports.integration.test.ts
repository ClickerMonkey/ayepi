/**
 * The ports on a REAL Postgres, under concurrency: several pools stand in for several replicas.
 *
 * Run with: `pnpm --filter @ayepi/postgres test:integration` (AYEPI_POSTGRES_URL, or Docker for a container).
 */
import { describe, it, expect, afterEach, inject } from 'vitest';
import pg from 'pg';
import { postgresPubSub, postgresQueue, postgresStore, transaction } from '../src/index';
import { postgresRateStore } from '../src/rate';
import { fresh, until, wait } from './helpers';

let pools: pg.Pool[] = [];
let subs: { close(): void }[] = [];
const replica = (max = 10): pg.Pool => {
  const p = new pg.Pool({ connectionString: inject('postgresUrl'), max });
  p.on('error', () => {}); // a terminated idle client
  pools.push(p);
  return p;
};
const pubsub = (...args: Parameters<typeof postgresPubSub>): ReturnType<typeof postgresPubSub> => {
  const ps = postgresPubSub(...args);
  subs.push(ps);
  return ps;
};
/** A clock the test moves: lease, delay and ttl deadlines pass when the test says so, never because the runner stalled. */
const manualClock = (): { now: () => number; advance: (ms: number) => void } => {
  let t = Date.now();
  return { now: () => t, advance: (ms) => void (t += ms) };
};
/* each test's replicas go away with it, so the server's connection limit is never reached */
afterEach(async () => {
  for (const s of subs) {s.close();}
  await Promise.all(pools.map((p) => p.end()));
  pools = [];
  subs = [];
});

describe('postgresQueue on a real server', () => {
  it('concurrent poppers on four replicas never lease the same item twice', async () => {
    const prefix = fresh();
    const queues = Array.from({ length: 4 }, () => postgresQueue(replica(), { prefix }));
    await Promise.all(queues.map((q) => q.ready));
    const total = 600;
    await Promise.all(Array.from({ length: total }, (_v, i) => queues[i % 4]!.push(`item-${i}`)));
    const leased: string[] = [];
    /* 16 workers (4 per replica) race to pop in small batches until the queue is empty */
    await Promise.all(Array.from({ length: 16 }, async (_v, w) => {
      const q = queues[w % 4]!;
      for (;;) {
        const got = await q.pop(7, 30_000);
        if (got.length === 0) {break;}
        for (const p of got) {
          leased.push(p.body);
          expect(p.attempt).toBe(1);
        }
        await Promise.all(got.map((p) => q.ack(p)));
      }
    }));
    expect(leased).toHaveLength(total);
    expect(new Set(leased).size).toBe(total);
    expect(await queues[0]!.size()).toBe(0);
  });

  it('a lapsed lease is redelivered with attempt + 1 on another replica; the stale ack is refused', async () => {
    const prefix = fresh();
    const clock = manualClock();
    const a = postgresQueue(replica(), { prefix, now: clock.now });
    const b = postgresQueue(replica(), { prefix, now: clock.now });
    await a.push('job');
    const [first] = await a.pop(1, 200);
    expect(first?.attempt).toBe(1);
    expect(await b.pop(1, 200)).toEqual([]);
    clock.advance(250);
    const [second] = await b.pop(1, 10_000);
    expect(second).toMatchObject({ body: 'job', attempt: 2 });
    await a.ack(first!); // stale
    await a.fail(first!); // stale
    expect(await b.size()).toBe(1);
    expect(await a.pop(1, 200)).toEqual([]); // still held by b
    await b.ack(second!);
    expect(await a.size()).toBe(0);
  });

  it('concurrent reclaimers redeliver an expired item to exactly one of them', async () => {
    const prefix = fresh();
    const queues = Array.from({ length: 4 }, () => postgresQueue(replica(), { prefix }));
    await queues[0]!.push('x');
    await queues[0]!.pop(1, 100);
    await wait(150);
    const got = (await Promise.all(queues.flatMap((q) => [q.pop(1, 10_000), q.pop(1, 10_000)]))).flat();
    expect(got.map((p) => p.attempt)).toEqual([2]);
  });

  it('reclaims lapsed leases before fresh items, each from its partial index', async () => {
    const prefix = fresh();
    const raw = replica();
    const seen: { text: string; values?: unknown[] }[] = [];
    const recording = { query: (text: string, values?: unknown[]) => (seen.push({ text, values }), raw.query(text, values)), connect: () => raw.connect() };
    const q = postgresQueue(recording, { prefix });
    await q.push('leased');
    await q.pop(1, 200);
    await wait(50);
    await q.push('fresh');
    await wait(200);
    expect((await q.pop(1, 10_000)).map((p) => [p.body, p.attempt])).toEqual([['leased', 2]]);
    await raw.query(`INSERT INTO ${prefix}queue (name, body, visible_at, created_at) SELECT 'default', 'b' || g, g, 0 FROM generate_series(1, 20000) AS g`);
    await raw.query(`ANALYZE ${prefix}queue`);
    const lease = seen.filter((x) => x.text.includes('FOR UPDATE SKIP LOCKED')).at(-1)!;
    const plan = (await raw.query(`EXPLAIN ${lease.text}`, lease.values)).rows.map((r) => (r as Record<string, string>)['QUERY PLAN']).join('\n');
    expect(plan).toContain(`${prefix}queue_leased`);
    expect(plan).toContain(`${prefix}queue_ready`);
    expect(plan).not.toMatch(/Seq Scan on/);
    expect(plan).not.toMatch(/Sort/);
  });

  it('heartbeat extends the lease past its first deadline', async () => {
    const prefix = fresh();
    const clock = manualClock();
    const a = postgresQueue(replica(), { prefix, now: clock.now });
    const b = postgresQueue(replica(), { prefix, now: clock.now });
    await a.push('long');
    const [p] = await a.pop(1, 300);
    for (let i = 0; i < 4; i++) {
      clock.advance(150);
      await a.heartbeat(p!, 300);
      expect(await b.pop(1, 300)).toEqual([]); // 600 ms in, still held
    }
    await a.ack(p!);
    expect(await b.size()).toBe(0);
  });

  it('a delayed push becomes visible on time; fail puts it back after its delay', async () => {
    const clock = manualClock();
    const q = postgresQueue(replica(), { prefix: fresh(), now: clock.now });
    await q.push('later', { delay: 300 });
    expect(await q.pop(1, 1000)).toEqual([]);
    clock.advance(350);
    const [p] = await q.pop(1, 1000);
    expect(p?.body).toBe('later');
    await q.fail(p!, 300);
    expect(await q.pop(1, 1000)).toEqual([]);
    clock.advance(350);
    expect((await q.pop(1, 1000))[0]?.attempt).toBe(2);
  });

  it('concurrent pushes with one dedupe key keep one item', async () => {
    const prefix = fresh();
    const queues = Array.from({ length: 3 }, () => postgresQueue(replica(), { prefix }));
    await Promise.all(Array.from({ length: 30 }, (_v, i) => queues[i % 3]!.push(`v${i}`, { dedupeKey: 'once' })));
    expect(await queues[0]!.size()).toBe(1);
  });

  it('dead letters', async () => {
    const q = postgresQueue(replica(), { prefix: fresh() });
    await q.deadLetter('body', 'boom');
    expect(await q.dead()).toMatchObject([{ body: 'body', error: 'boom' }]);
    expect(await q.deadCount()).toBe(1);
  });

  it('replicas starting at once migrate once', async () => {
    const prefix = fresh();
    const all = Array.from({ length: 6 }, () => postgresQueue(replica(2), { prefix }));
    await Promise.all(all.map((q) => q.ready));
    const p = replica(1);
    expect((await p.query(`SELECT component, version FROM ${prefix}migrations`)).rows).toEqual([{ component: 'queue', version: 2 }]);
  });
});

describe('postgresStore on a real server', () => {
  it('increment is atomic under concurrency across replicas', async () => {
    const prefix = fresh();
    const stores = Array.from({ length: 4 }, () => postgresStore(replica(), { prefix }));
    const results = await Promise.all(Array.from({ length: 400 }, (_v, i) => stores[i % 4]!.increment('n', 1, 60_000)));
    expect(await stores[0]!.get('n')).toBe('400');
    expect(new Set(results).size).toBe(400); // every caller saw its own step
    await Promise.all(Array.from({ length: 100 }, (_v, i) => stores[i % 4]!.increment('n', -2)));
    expect(await stores[1]!.get('n')).toBe('200');
  });

  it('setIfNotExists races: exactly one winner for an absent key and for an expired one', async () => {
    const prefix = fresh();
    const stores = Array.from({ length: 4 }, () => postgresStore(replica(), { prefix }));
    await Promise.all(stores.map((s) => s.ready)); // warm every pool, so the race is between statements, not connects
    await Promise.all(stores.map((s) => s.get('warm')));
    /* the ttl outlives the race: a winner can only be displaced by the claim being non-atomic, never by expiry */
    const race = async (key: string): Promise<number> =>
      (await Promise.all(Array.from({ length: 60 }, (_v, i) => stores[i % 4]!.setIfNotExists(key, `w${i}`, 30_000)))).filter(Boolean).length;
    expect(await race('claim')).toBe(1);
    expect(await race('claim')).toBe(0);
    await stores[0]!.set('expiring', 'old', 100);
    await wait(150);
    expect(await race('expiring')).toBe(1); // expired: taken over by exactly one
    expect(await stores[1]!.get('expiring')).toMatch(/^w\d+$/);
  });

  it('a key revived while sweeps run on other replicas always survives', async () => {
    const prefix = fresh();
    const stores = Array.from({ length: 3 }, () => postgresStore(replica(), { prefix }));
    for (let i = 0; i < 20; i++) {
      await stores[0]!.set(`k${i}`, 'old', 5);
    }
    await wait(20);
    await Promise.all(Array.from({ length: 20 }, (_v, i) => [stores[1]!.sweep(), stores[2]!.set(`k${i}`, 'new', 60_000), stores[1]!.sweep()]).flat());
    for (let i = 0; i < 20; i++) {expect(await stores[0]!.get(`k${i}`)).toBe('new');}
  });

  it('ttl expiry is lazy for reads and swept on demand', async () => {
    const prefix = fresh();
    const clock = manualClock();
    const s = postgresStore(replica(), { prefix, now: clock.now });
    await s.set('t', 'v', 150);
    await s.set('keep', 'v');
    expect(await s.get('t')).toBe('v');
    clock.advance(200);
    expect(await s.get('t')).toBeUndefined();
    expect(await s.sweep()).toBe(1);
    expect(await s.get('keep')).toBe('v');
  });
});

describe('postgresPubSub on a real server', () => {
  it('delivers across two replicas, large messages included', async () => {
    const prefix = fresh();
    const a = pubsub(replica(), { prefix });
    const b = pubsub(replica(), { prefix });
    const heardA: string[] = [];
    const heardB: string[] = [];
    a.subscribe((m) => heardA.push(m));
    b.subscribe((m) => heardB.push(m));
    await Promise.all([a.listening, b.listening]); // both subscribed: what is published from now on reaches them
    const big = 'é'.repeat(6000); // 12 000 bytes: over the notification limit
    await a.publish('one');
    await b.publish(big);
    await until(() => heardA.length === 2 && heardB.length === 2);
    await wait(100);
    expect(heardA).toEqual(['one', big]);
    expect(heardB).toEqual(['one', big]);
    a.close();
    b.close();
  });

  it('a terminated listening connection falls back to polling and reconnects', async () => {
    const prefix = fresh();
    const errors: unknown[] = [];
    const a = pubsub(replica(), { prefix });
    const b = pubsub(replica(), { prefix, poll: 50, onError: (e) => errors.push(e) });
    const heard: string[] = [];
    b.subscribe((m) => heard.push(m));
    await b.listening; // its LISTEN connection is up, so there is one to terminate
    const admin = replica(1);
    const killed = await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND pid <> pg_backend_pid()`, [`LISTEN "${prefix}pubsub"`]);
    expect(killed.rowCount).toBe(1);
    await a.publish('during');
    await until(() => heard.length === 1);
    await until(async () => (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE query = $1`, [`LISTEN "${prefix}pubsub"`])).rowCount === 1);
    await a.publish('after');
    await until(() => heard.length === 2);
    await wait(150);
    expect(heard).toEqual(['during', 'after']);
    a.close();
    b.close();
  });
});

describe('postgresPubSub catch-up on a real server', () => {
  it('a backlog of more than one page published while the connection was down is delivered once each', async () => {
    const prefix = fresh();
    const a = pubsub(replica(), { prefix, listen: false });
    const b = pubsub(replica(), { prefix, poll: 60_000 }); // no polling help: only the reconnect catch-up
    const heard: string[] = [];
    b.subscribe((m) => heard.push(m));
    await b.listening;
    const admin = replica(1);
    await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1`, [`LISTEN "${prefix}pubsub"`]);
    await Promise.all(Array.from({ length: 1300 }, (_v, i) => a.publish(`m${i}`)));
    await until(() => heard.length >= 1300, 10_000);
    await a.publish('live');
    await until(() => heard.length === 1301);
    await wait(200);
    expect(heard).toHaveLength(1301);
    expect(new Set(heard).size).toBe(1301);
  });
});

describe('postgresRateStore on a real server', () => {
  it('a key spelled like a window row queues on its base key lock', async () => {
    const prefix = fresh();
    const s = postgresRateStore(replica(), { prefix });
    await s.ready;
    const holder = await replica(1).connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ayepi:rate:${prefix}:x`]);
    let done = 0;
    const hits = [s.consume('x', { limit: 5, window: 60_000, algorithm: 'sliding-window' }, Date.now(), 1), s.consume('x|0', { limit: 5, window: 60_000, algorithm: 'fixed-window' }, Date.now(), 1)]
      .map((p) => p.then(() => void done++));
    await wait(300);
    expect(done).toBe(0); // both wait for the base key's lock
    await holder.query('COMMIT');
    holder.release();
    await Promise.all(hits);
    expect(done).toBe(2);
  });

  it('admits exactly the limit under concurrent hits from several replicas', async () => {
    const prefix = fresh();
    const stores = Array.from({ length: 4 }, () => postgresRateStore(replica(), { prefix }));
    const rule = { limit: 25, window: 60_000, algorithm: 'sliding-window', countRejected: false } as const;
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 100 }, (_v, i) => stores[i % 4]!.consume('user', rule, now, 1)));
    expect(results.filter((r) => r.allowed)).toHaveLength(25);
    await stores[0]!.reset('user');
    expect((await stores[1]!.consume('user', rule, now, 1)).allowed).toBe(true);
  });
});

describe('postgresQueue holds and removal on a real server', () => {
  it('poppers and removers race without sharing an item, and held items stay put', async () => {
    const prefix = fresh();
    const queues = Array.from({ length: 4 }, () => postgresQueue(replica(), { prefix }));
    await Promise.all(queues.map((q) => q.ready));
    await queues[0]!.hold('paused');
    const total = 600;
    await Promise.all(Array.from({ length: total }, (_v, i) => queues[i % 4]!.push(`item-${i}`, { tags: i % 3 === 0 ? ['paused'] : ['job'], priority: i % 5 })));
    const leased: string[] = [];
    const removed: string[] = [];
    await Promise.all([
      ...Array.from({ length: 8 }, async (_v, w) => {
        for (;;) {
          const got = await queues[w % 4]!.pop(7, 30_000);
          if (got.length === 0) {break;}
          leased.push(...got.map((p) => p.body));
        }
      }),
      ...Array.from({ length: 4 }, async (_v, w) => {
        for (;;) {
          const got = await queues[w % 4]!.remove({ tags: ['job'], limit: 5 });
          if (got.length === 0) {break;}
          removed.push(...got.map((i) => i.body));
        }
      }),
    ]);
    const taken = [...leased, ...removed];
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.length).toBe(400);
    expect(await queues[0]!.count({ tags: ['paused'], leased: false })).toBe(200);
  });

  it('leasing and tag queries use the indexes', async () => {
    const prefix = fresh();
    const pool = replica();
    const q = postgresQueue(pool, { prefix });
    await q.ready;
    await pool.query(`INSERT INTO ${prefix}queue (name, body, visible_at, created_at, priority, tags)
      SELECT 'default', 'b' || i, 0, 0, i % 5, ARRAY['type:' || (i % 50)] FROM generate_series(1, 50000) AS i`);
    await pool.query(`ANALYZE ${prefix}queue`);
    const plan = async (sql: string): Promise<string> => (await pool.query(`EXPLAIN ${sql}`)).rows.map((r) => (r as { 'QUERY PLAN': string })['QUERY PLAN']).join('\n');
    expect(await plan(`SELECT id FROM ${prefix}queue WHERE name = 'default' AND lease_token IS NULL AND visible_at <= 1
      ORDER BY priority DESC, visible_at, id LIMIT 10`)).toContain(`${prefix}queue_ready_p`);
    expect(await plan(`SELECT count(*) FROM ${prefix}queue WHERE tags @> ARRAY['type:7']`)).toContain(`${prefix}queue_tags`);
    /* the cost of stepping over held items ahead of the eligible ones */
    const timePop = async (): Promise<number> => {
      const start = performance.now();
      for (let i = 0; i < 20; i++) {await q.pop(1, 30_000);}
      return (performance.now() - start) / 20;
    };
    const open = await timePop();
    /* worst case: every backlogged item held, and the eligible ones queued behind all of them */
    for (let i = 0; i < 50; i++) {await q.hold(`type:${i}`);}
    for (let i = 0; i < 20; i++) {await q.push(`eligible-${i}`);}
    const behind = await timePop();
    console.log(`pop: ${open.toFixed(2)}ms with no holds, ${behind.toFixed(2)}ms behind 50k held items`);
    expect(await q.count({ leased: true })).toBe(40);
  });
});

describe('listening, schemas and transactions on a real server', () => {
  it('two pub/subs on a pool of two leave a connection for queries, and hear from the moment listening settles', async () => {
    const pool = replica(2);
    const other = replica();
    const [p1, p2] = [fresh(), fresh()];
    const a = pubsub(pool, { prefix: p1 });
    const b = pubsub(pool, { prefix: p2 });
    const heard: string[] = [];
    a.subscribe((m) => heard.push(m));
    b.subscribe((m) => heard.push(m));
    await Promise.all([a.listening, b.listening]);
    expect((await pool.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]);
    await pubsub(other, { prefix: p1 }).publish('one');
    await pubsub(other, { prefix: p2 }).publish('two');
    await until(() => heard.length === 2);
    expect(heard.sort()).toEqual(['one', 'two']);
  });

  it('listens on a pg Client of its own, leaving a pool of one to the queries', async () => {
    const pool = replica(1);
    const prefix = fresh();
    const url = inject('postgresUrl');
    const a = pubsub(pool, { prefix, listenClient: () => new pg.Client({ connectionString: url }) });
    const heard: string[] = [];
    a.subscribe((m) => heard.push(m));
    await a.listening;
    await pool.query('SELECT 1');
    await pubsub(replica(), { prefix }).publish('hi');
    await until(() => heard.length === 1);
  });

  it('works wholly inside a schema, and refuses a foreign table there', async () => {
    const pool = replica();
    const prefix = fresh();
    const schema = `s_${prefix}`.toLowerCase();
    const q = postgresQueue(pool, { prefix, schema });
    const store = postgresStore(pool, { prefix, schema });
    await Promise.all([q.ready, store.ready]);
    await q.push('a', { tags: ['t'], priority: 1 });
    await store.set('run:1:a', 'v');
    await store.set('run:2:a', 'v');
    expect(await store.keys('run:1:')).toEqual(['run:1:a']);
    expect(await store.deletePrefix('run:')).toBe(2);
    expect((await q.list({ order: 'next' }))[0]).toMatchObject({ priority: 1, tags: ['t'] });
    const other = fresh();
    await pool.query(`CREATE TABLE "${schema}".${other}kv (key text PRIMARY KEY, value text NOT NULL, expires_at timestamptz)`);
    await expect(postgresStore(pool, { prefix: other, schema }).ready).rejects.toThrow('timestamp with time zone');
  });

  it('holds and removes atomically with the application\'s own writes', async () => {
    const pool = replica();
    const prefix = fresh();
    const q = postgresQueue(pool, { prefix });
    await q.push('a', { tags: ['run:1'] });
    await expect(transaction(pool, async (c) => {
      await q.hold('run:1', undefined, c);
      expect(await q.remove({ tags: ['run:1'] }, c)).toHaveLength(1);
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(await q.size()).toBe(1);
    expect(await q.holds()).toEqual([]);
    const removed = await transaction(pool, async (c) => q.remove({ tags: ['run:1'] }, c));
    expect(removed.map((i) => i.body)).toEqual(['a']);
  });
});
