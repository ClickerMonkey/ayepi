import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createWork, defineWork, WorkCancelledError } from '@ayepi/work';
import { migrate, postgresBackend, postgresQueue, type PostgresQueue, type PostgresQueueOptions } from '../src/index';
import { clock, fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const setup = (opts: PostgresQueueOptions = {}): { q: PostgresQueue; c: ReturnType<typeof clock>; prefix: string } => {
  const c = clock();
  const prefix = fresh();
  return { q: postgresQueue(pool, { prefix, now: c.now, ...opts }), c, prefix };
};
const bodies = async (q: PostgresQueue, max = 10): Promise<string[]> => (await q.pop(max, 1000)).map((p) => p.body);

describe('postgresQueue priority', () => {
  it('leases higher priority first, oldest first within a priority', async () => {
    const { q, c } = setup();
    await q.push('low', { priority: -1 });
    await q.push('a');
    c.advance(1);
    await q.push('high', { priority: 2.5 });
    await q.push('b');
    await q.push('inf', { priority: Number.POSITIVE_INFINITY }); // not finite: 0
    expect(await bodies(q, 1)).toEqual(['high']);
    expect(await bodies(q)).toEqual(['a', 'b', 'inf', 'low']);
  });

  it('reclaims lapsed leases before fresh items of any priority, highest first', async () => {
    const { q, c } = setup();
    await q.push('old');
    await q.push('older-high', { priority: 1 });
    await q.pop(2, 100);
    c.advance(100);
    await q.push('fresh', { priority: 9 });
    expect(await bodies(q, 2)).toEqual(['older-high', 'old']);
  });

  it('priority: false is oldest first', async () => {
    const { q } = setup({ priority: false });
    await q.push('a');
    await q.push('b', { priority: 5 });
    expect(await bodies(q)).toEqual(['a', 'b']);
  });
});

describe('postgresQueue tags', () => {
  it('stores pushed and classified tags', async () => {
    const { q } = setup({ classify: (b) => [`body:${b}`, 'x'] });
    await q.push('a', { tags: ['x', 'y'] });
    expect((await q.list())[0]!.tags).toEqual(['x', 'y', 'body:a']);
  });

  it('a throwing classifier fails the push', async () => {
    const { q } = setup({ classify: () => { throw new Error('bad body'); } });
    await expect(q.push('a')).rejects.toThrow('bad body');
    expect(await q.size()).toBe(0);
  });

  it('holds: held items stay, spend nothing and come back on release; each queue has its own', async () => {
    const { q, c, prefix } = setup();
    const other = postgresQueue(pool, { prefix, now: c.now, name: 'other' });
    await q.push('a', { tags: ['job:1', 'q"uo,te'] });
    await q.push('b');
    await other.push('o', { tags: ['job:1'] });
    await q.hold('job:1', { by: 'me' });
    c.advance(5);
    await q.hold('job:1', { by: 'you' });
    await q.hold('another');
    expect(await q.holds()).toEqual([{ tag: 'another', createdAt: expect.any(Number) }, { tag: 'job:1', info: { by: 'you' }, createdAt: 1_000_000 }]);
    expect(await other.holds()).toEqual([]);
    expect(await bodies(other)).toEqual(['o']);
    expect(await bodies(q)).toEqual(['b']);
    await q.release('job:1');
    await q.release('never');
    expect(await q.pop(5, 100)).toMatchObject([{ body: 'a', attempt: 1 }]);
    /* a held lapsed lease is not redelivered until released */
    await q.hold('q"uo,te');
    c.advance(1000);
    expect((await bodies(q))).toEqual(['b']);
    await q.release('q"uo,te');
    expect(await q.pop(5, 100)).toMatchObject([{ body: 'a', attempt: 2 }]);
  });

  it('counts, lists and removes by tag and lease state', async () => {
    const { q, c } = setup();
    await q.push('a', { tags: ['type:x', 'run:1'], priority: 2 });
    await q.push('b', { tags: ['type:y', 'run:1'] });
    await q.push('c', { tags: ['type:x'], delay: 500 });
    await q.push('d');
    const [leased] = await q.pop(1, 100);
    expect(await q.count()).toBe(4);
    expect(await q.count({ tags: ['run:1'] })).toBe(2);
    expect(await q.count({ tags: [] })).toBe(4);
    expect(await q.count({ tags: ['run:1', 'type:x'] })).toBe(1);
    expect(await q.count({ anyTag: ['type:y', 'type:x'] })).toBe(3);
    expect(await q.count({ anyTag: [] })).toBe(0);
    expect(await q.count({ leased: true })).toBe(1);
    expect(await q.count({ leased: false })).toBe(3);
    expect(await q.count({ visible: true })).toBe(2);
    expect(await q.count({ visible: false })).toBe(2);
    expect(await q.countBy('type:')).toEqual({ 'type:x': 2, 'type:y': 1 });
    const page = await q.list({ limit: 2 });
    expect(page).toEqual([
      { id: '1', tags: ['type:x', 'run:1'], priority: 2, attempt: 1, leased: true, visibleAt: c.now() + 100, createdAt: c.now(), cursor: '1' },
      { id: '2', tags: ['type:y', 'run:1'], priority: 0, attempt: 0, leased: false, visibleAt: c.now(), createdAt: c.now(), cursor: '2' },
    ]);
    const rest = await q.list({ after: page[1]!.id, bodies: true });
    expect(rest.map((i) => [i.body, i.tags])).toEqual([['c', ['type:x']], ['d', []]]);
    await expect(q.list({ after: 'x' })).rejects.toThrow('not a list cursor');
    expect(await q.remove({ tags: ['run:1'] })).toEqual([{ id: '2', body: 'b', tags: ['type:y', 'run:1'] }]);
    expect(await q.remove({ tags: ['run:1'] })).toEqual([]);
    c.advance(100);
    expect((await q.remove({ anyTag: ['type:x'], limit: 1 })).map((i) => i.body)).toEqual(['a']);
    await q.ack(leased!);
    expect(await q.size()).toBe(2);
    await expect(q.remove({})).rejects.toThrow('tag filter');
    expect(await q.remove({ anyTag: [] })).toEqual([]);
  });

  it('the database clock serves queries when no clock is given', async () => {
    const q = postgresQueue(pool, { prefix: fresh() });
    await q.push('a', { tags: ['t'], delay: 60_000 });
    await q.hold('h');
    expect(await q.count({ tags: ['t'], visible: false })).toBe(1);
    expect((await q.holds())[0]!.createdAt).toBeGreaterThan(1_000_000_000_000);
  });

  it('reclassify tags the items nothing classified, in batches', async () => {
    const { q: plain, c, prefix } = setup();
    for (const b of ['a', 'b', 'c']) {await plain.push(b);}
    await plain.push('tagged', { tags: ['kept'] });
    expect(await plain.reclassify()).toBe(0);
    const q = postgresQueue(pool, { prefix, now: c.now, classify: (b) => (b === 'b' ? [] : [`k:${b}`]) });
    expect(await q.reclassify(2)).toBe(2);
    expect(await q.reclassify()).toBe(1);
    expect(await q.reclassify()).toBe(0);
    expect((await q.list()).map((i) => i.tags)).toEqual([['k:a'], [], ['k:c'], ['kept']]);
  });

  it('migrates a table that has only the base columns, keeping its items', async () => {
    const prefix = fresh();
    const t = `${prefix}queue`;
    await migrate(pool, prefix, 'queue', [[
      `CREATE TABLE ${t} (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL,
        visible_at bigint NOT NULL, lease_token text, attempt integer NOT NULL DEFAULT 0, dedupe_key text, created_at bigint NOT NULL)`,
      `CREATE INDEX ${t}_leased ON ${t} (name, visible_at, id) WHERE lease_token IS NOT NULL`,
      `CREATE INDEX ${t}_ready ON ${t} (name, visible_at, id) WHERE lease_token IS NULL`,
      `CREATE UNIQUE INDEX ${t}_dedupe ON ${t} (name, dedupe_key) WHERE dedupe_key IS NOT NULL`,
      `CREATE TABLE ${prefix}queue_dead (id bigserial PRIMARY KEY, name text NOT NULL, body text NOT NULL, error text NOT NULL, at bigint NOT NULL)`,
      `CREATE INDEX ${prefix}queue_dead_name ON ${prefix}queue_dead (name, id)`,
    ]]);
    await pool.query(`INSERT INTO ${t} (name, body, visible_at, created_at) VALUES ('default', 'kept', 0, 0)`);
    const q = postgresQueue(pool, { prefix });
    await q.push('urgent', { priority: 1 });
    expect(await bodies(q)).toEqual(['urgent', 'kept']);
    const indexes = (await pool.query('SELECT indexname FROM pg_indexes WHERE tablename = $1', [t])).rows.map((r) => (r as { indexname: string }).indexname);
    expect(indexes.sort()).toEqual([`${t}_dedupe`, `${t}_leased_p`, `${t}_pkey`, `${t}_ready_p`, `${t}_tags`]);
  });
});

describe('work engine on postgres', () => {
  it('holds, releases and cancels queued work by tag', async () => {
    const job = defineWork('job', (i: number, ctx) => ctx.result(i));
    const backend = postgresBackend(pool, { prefix: fresh(), pubsub: { listen: false, poll: 20 } });
    await backend.ready;
    const w = createWork({ ...backend, work: [job] as const, pollInterval: 20, tags: ({ type }) => [`type:${type}`] });
    try {
      await w.hold('type:job');
      const a = w.enqueue(job(1), { tags: ['batch'] });
      const b = w.enqueue(job(2));
      const cancelled = expect(a.result()).rejects.toThrow(WorkCancelledError);
      while ((await backend.queue.count({ tags: ['type:job'] })) < 2) {await new Promise((r) => setTimeout(r, 10));}
      expect(await w.cancelQueued({ tags: ['batch'] })).toBe(1);
      await cancelled;
      await w.release('type:job');
      expect(await b.result()).toBe(2);
    } finally {
      await w.stop();
      backend.pubsub.close();
    }
  });
});
