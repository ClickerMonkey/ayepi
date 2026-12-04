import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { postgresQueue, type PostgresQueue } from '../src/index';
import { clock, fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const setup = (): { q: PostgresQueue; c: ReturnType<typeof clock>; prefix: string } => {
  const c = clock();
  const prefix = fresh();
  return { q: postgresQueue(pool, { prefix, now: c.now }), c, prefix };
};

describe('postgresQueue', () => {
  it('pushes, leases oldest first and acks', async () => {
    const { q } = setup();
    await q.ready;
    await q.push('a');
    await q.push('b');
    await q.push('c');
    expect(await q.size()).toBe(3);
    const got = await q.pop(2, 1000);
    expect(got.map((p) => [p.body, p.attempt])).toEqual([['a', 1], ['b', 1]]);
    expect((await q.pop(5, 1000)).map((p) => p.body)).toEqual(['c']); // leased items stay hidden
    await q.ack(got[0]!);
    expect(await q.size()).toBe(2);
    expect(await q.pop(5, 1000)).toEqual([]);
  });

  it('a delayed push is invisible until due', async () => {
    const { q, c } = setup();
    await q.push('later', { delay: 500 });
    expect(await q.pop(1, 1000)).toEqual([]);
    c.advance(500);
    expect((await q.pop(1, 1000))[0]?.body).toBe('later');
  });

  it('a lapsed lease is redelivered with attempt + 1, and the stale holder can no longer touch it', async () => {
    const { q, c } = setup();
    await q.push('x');
    const [first] = await q.pop(1, 100);
    c.advance(100);
    const [second] = await q.pop(1, 100);
    expect(second).toMatchObject({ body: 'x', attempt: 2 });
    await q.ack(first!); // stale token: refused
    await q.heartbeat(first!, 10_000); // refused too
    await q.fail(first!); // and this
    expect(await q.size()).toBe(1);
    expect(await q.pop(1, 100)).toEqual([]); // still leased by the second worker
    c.advance(100); // the second lease lapses at its own deadline, untouched by the stale heartbeat
    const [third] = await q.pop(1, 100);
    expect(third?.attempt).toBe(3);
    await q.ack(third!);
    expect(await q.size()).toBe(0);
  });

  it('reclaims a lapsed lease before leasing fresh items, even ones visible earlier', async () => {
    const { q, c } = setup();
    await q.push('leased');
    await q.pop(1, 100); // its deadline is 1 000 100
    c.advance(50);
    await q.push('fresh'); // visible since 1 000 050, before the deadline
    c.advance(50);
    expect((await q.pop(1, 100)).map((p) => [p.body, p.attempt])).toEqual([['leased', 2]]);
    expect((await q.pop(5, 100)).map((p) => [p.body, p.attempt])).toEqual([['fresh', 1]]);
  });

  it('a pop fills up with fresh items after the reclaimed ones', async () => {
    const { q, c } = setup();
    await q.push('a');
    await q.push('b');
    await q.pop(1, 100);
    c.advance(100);
    expect((await q.pop(5, 100)).map((p) => p.body)).toEqual(['a', 'b']);
    expect(await q.pop(0, 100)).toEqual([]);
  });

  it('fractional delays and visibilities round up to whole milliseconds', async () => {
    const { q, c } = setup();
    await q.push('x', { delay: 10.3 });
    c.advance(10);
    expect(await q.pop(1, 0.4)).toEqual([]);
    c.advance(1);
    const [p] = await q.pop(1, 20.5); // deadline +21
    await q.heartbeat(p!, 20.5);
    await q.fail(p!, 5.5);
    c.advance(5);
    expect(await q.pop(1, 1)).toEqual([]);
    c.advance(1);
    expect((await q.pop(1, 1))[0]?.attempt).toBe(2);
  });

  it('heartbeat extends the lease', async () => {
    const { q, c } = setup();
    await q.push('x');
    const [p] = await q.pop(1, 100);
    c.advance(90);
    await q.heartbeat(p!, 100);
    c.advance(90);
    expect(await q.pop(1, 100)).toEqual([]);
    c.advance(10);
    expect((await q.pop(1, 100))[0]?.attempt).toBe(2);
  });

  it('fail returns the item after the delay; the next receive is attempt + 1', async () => {
    const { q, c } = setup();
    await q.push('x');
    const [p] = await q.pop(1, 10_000);
    await q.fail(p!, 50);
    expect(await q.pop(1, 100)).toEqual([]);
    c.advance(50);
    expect((await q.pop(1, 100))[0]?.attempt).toBe(2);
    const { q: q2 } = setup();
    await q2.push('y');
    const [r] = await q2.pop(1, 100);
    await q2.fail(r!); // no delay: visible at once
    expect((await q2.pop(1, 100))[0]?.body).toBe('y');
  });

  it('dedupes by key while the first is queued, then frees the key', async () => {
    const { q } = setup();
    await q.push('one', { dedupeKey: 'k' });
    await q.push('two', { dedupeKey: 'k' });
    await q.push('three', { dedupeKey: '' }); // an empty key does not dedupe
    expect(await q.size()).toBe(2);
    const got = await q.pop(5, 100);
    expect(got.map((p) => p.body)).toEqual(['one', 'three']);
    for (const p of got) {await q.ack(p);}
    await q.push('four', { dedupeKey: 'k' });
    expect((await q.pop(1, 100))[0]?.body).toBe('four');
  });

  it('named queues share the table without seeing each other', async () => {
    const prefix = fresh();
    const a = postgresQueue(pool, { prefix, name: 'a' });
    const b = postgresQueue(pool, { prefix, name: 'b' });
    await a.push('for-a');
    expect(await b.pop(5, 100)).toEqual([]);
    expect(await b.size()).toBe(0);
    expect((await a.pop(5, 100))[0]?.body).toBe('for-a');
  });

  it('dead letters, oldest first, with a limit', async () => {
    const { q, c } = setup();
    await q.deadLetter('b1', 'e1');
    c.advance(1);
    await q.deadLetter('b2', 'e2');
    expect(await q.dead()).toMatchObject([{ body: 'b1', error: 'e1', at: 1_000_000 }, { body: 'b2', error: 'e2', at: 1_000_001 }]);
    expect(await q.dead(1)).toHaveLength(1);
  });

  it('ignores handles it did not issue', async () => {
    const { q } = setup();
    await q.push('x');
    const foreign = { body: 'x', handle: 'nope', attempt: 1 };
    await q.ack(foreign);
    await q.heartbeat(foreign, 10);
    await q.fail(foreign);
    expect(await q.size()).toBe(1);
  });

  it('uses the database clock by default', async () => {
    const q = postgresQueue(pool, { prefix: fresh() });
    await q.push('now');
    await q.push('later', { delay: 60_000 });
    expect((await q.pop(5, 1000)).map((p) => p.body)).toEqual(['now']);
  });

  it('rejects a bad prefix, and every operation rejects when the migration failed', async () => {
    expect(() => postgresQueue(pool, { prefix: 'bad-prefix' })).toThrow();
    expect(() => postgresQueue(pool, { prefix: 'x'.repeat(41) })).toThrow();
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}queue (id integer)`); // a table in the way, without the columns
    const q = postgresQueue(pool, { prefix });
    await expect(q.ready).rejects.toThrow();
    await expect(q.push('x')).rejects.toThrow();
    const { rows } = await pool.query(`SELECT to_regclass('${prefix}migrations') AS t`);
    expect(rows).toEqual([{ t: null }]); // the whole migration rolled back
  });

  it('a migration that fails part-way leaves nothing behind', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}queue_dead (id integer)`); // the last statement (an index on name) fails
    const q = postgresQueue(pool, { prefix });
    await expect(q.ready).rejects.toThrow();
    const { rows } = await pool.query(`SELECT to_regclass('${prefix}queue') AS q, to_regclass('${prefix}migrations') AS m`);
    expect(rows).toEqual([{ q: null, m: null }]); // the queue table from the first statement was rolled back too
  });

  it('migrates once: a second store on the same prefix finds the tables at the latest version', async () => {
    const { q, prefix } = setup();
    await q.push('x');
    const again = postgresQueue(pool, { prefix: prefix.toUpperCase() }); // identifiers fold to lower case
    await again.ready;
    expect(await again.size()).toBe(1);
    const { rows } = await pool.query(`SELECT component, version FROM ${prefix}migrations`);
    expect(rows).toEqual([{ component: 'queue', version: 2 }]);
  });
});
