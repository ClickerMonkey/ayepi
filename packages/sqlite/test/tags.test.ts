import { describe, it, expect } from 'vitest';
import { createWork, defineWork, WorkCancelledError } from '@ayepi/work';
import { sqliteBackend, sqliteQueue, type SqliteQueue, type SqliteQueueOptions } from '../src/index';
import { clock, memory, sharedFile } from './helpers';

const setup = (opts: SqliteQueueOptions = {}): { q: SqliteQueue; c: ReturnType<typeof clock>; db: ReturnType<typeof memory> } => {
  const c = clock();
  const db = memory();
  return { q: sqliteQueue(db, { now: c.now, ...opts }), c, db };
};
const bodies = (q: SqliteQueue, max = 10): string[] => q.pop(max, 1000).map((p) => p.body);

describe('sqliteQueue priority', () => {
  it('leases higher priority first, oldest first within a priority', () => {
    const { q, c } = setup();
    q.push('low', { priority: -1 });
    q.push('a');
    c.advance(1);
    q.push('high', { priority: 2.5 });
    q.push('b');
    expect(bodies(q, 1)).toEqual(['high']);
    expect(bodies(q)).toEqual(['a', 'b', 'low']);
  });

  it('priority: false is oldest first', () => {
    const { q } = setup({ priority: false });
    q.push('a');
    q.push('b', { priority: 5 });
    expect(bodies(q)).toEqual(['a', 'b']);
  });
});

describe('sqliteQueue tags', () => {
  it('stores pushed and classified tags, with dedupe keys too', () => {
    const { q } = setup({ classify: (b) => [`body:${b}`, 'x'] });
    q.push('a', { tags: ['x', 'y'], dedupeKey: 'k' });
    q.push('a', { dedupeKey: 'k' });
    expect(q.list().map((i) => i.tags)).toEqual([['x', 'y', 'body:a']]);
  });

  it('holds: held items stay, spend nothing and come back on release; each queue has its own', () => {
    const { q, c, db } = setup();
    const other = sqliteQueue(db, { now: c.now, name: 'other' });
    q.push('a', { tags: ['job:1', 'q"uo,te'] });
    q.push('b');
    other.push('o', { tags: ['job:1'] });
    q.hold('job:1', { by: 'me' });
    c.advance(5);
    q.hold('job:1', { by: 'you' });
    q.hold('another');
    expect(q.holds()).toEqual([{ tag: 'another', createdAt: 1_000_005 }, { tag: 'job:1', info: { by: 'you' }, createdAt: 1_000_000 }]);
    expect(other.holds()).toEqual([]);
    expect(bodies(other)).toEqual(['o']);
    expect(bodies(q)).toEqual(['b']);
    q.release('job:1');
    q.release('never');
    expect(q.pop(5, 100)).toMatchObject([{ body: 'a', attempt: 1 }]);
    q.hold('q"uo,te');
    c.advance(1000);
    expect(bodies(q)).toEqual(['b']);
    q.release('q"uo,te');
    expect(q.pop(5, 100)).toMatchObject([{ body: 'a', attempt: 2 }]);
  });

  it('counts, lists and removes by tag and lease state', () => {
    const { q, c } = setup();
    q.push('a', { tags: ['type:x', 'run:1'], priority: 2 });
    q.push('b', { tags: ['type:y', 'run:1'] });
    q.push('c', { tags: ['type:x'], delay: 500 });
    q.push('d');
    const [leased] = q.pop(1, 100);
    expect(q.count()).toBe(4);
    expect(q.count({ tags: ['run:1'] })).toBe(2);
    expect(q.count({ tags: [] })).toBe(4);
    expect(q.count({ tags: ['run:1', 'type:x'] })).toBe(1);
    expect(q.count({ anyTag: ['type:y', 'type:x'] })).toBe(3);
    expect(q.count({ anyTag: [] })).toBe(0);
    expect(q.count({ leased: true })).toBe(1);
    expect(q.count({ leased: false })).toBe(3);
    expect(q.count({ visible: true })).toBe(2);
    expect(q.count({ visible: false })).toBe(2);
    expect(q.countBy('type:')).toEqual({ 'type:x': 2, 'type:y': 1 });
    const page = q.list({ limit: 2 });
    expect(page).toEqual([
      { id: '1', tags: ['type:x', 'run:1'], priority: 2, attempt: 1, leased: true, visibleAt: c.now() + 100, createdAt: c.now(), cursor: '1' },
      { id: '2', tags: ['type:y', 'run:1'], priority: 0, attempt: 0, leased: false, visibleAt: c.now(), createdAt: c.now(), cursor: '2' },
    ]);
    expect(q.list({ after: page[1]!.id, bodies: true }).map((i) => [i.body, i.tags])).toEqual([['c', ['type:x']], ['d', []]]);
    expect(() => q.list({ after: 'x' })).toThrow('not a list cursor');
    expect(q.remove({ tags: ['run:1'] })).toEqual([{ id: '2', body: 'b', tags: ['type:y', 'run:1'] }]);
    expect(q.remove({ tags: ['run:1'] })).toEqual([]);
    c.advance(100);
    expect(q.list({ tags: ['run:1'] })[0]).toMatchObject({ attempt: 1, leased: false });
    expect(q.remove({ anyTag: ['type:x'], limit: 1 }).map((i) => i.body)).toEqual(['a']);
    q.ack(leased!);
    expect(q.size()).toBe(2);
    expect(() => q.remove({})).toThrow('tag filter');
    expect(q.remove({ anyTag: [] })).toEqual([]);
  });

  it('reclassify tags the items nothing classified, in batches', () => {
    const { q: plain, c, db } = setup();
    for (const b of ['a', 'b', 'c']) {plain.push(b);}
    plain.push('tagged', { tags: ['kept'] });
    expect(plain.reclassify()).toBe(0);
    const q = sqliteQueue(db, { now: c.now, classify: (b) => (b === 'b' ? [] : [`k:${b}`]) });
    expect(q.reclassify(2)).toBe(2);
    expect(q.reclassify()).toBe(1);
    expect(q.reclassify()).toBe(0);
    expect(q.list().map((i) => i.tags)).toEqual([['k:a'], [], ['k:c'], ['kept']]);
  });

  it('adds the columns to a table that has only the base ones, keeping its items', () => {
    const file = sharedFile(2);
    try {
      const [db, again] = file.dbs;
      db!.exec(`CREATE TABLE ayepi_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, body TEXT NOT NULL, visible_at INTEGER NOT NULL,
        lease_token TEXT, lease_until INTEGER, attempt INTEGER NOT NULL DEFAULT 0, dedupe_key TEXT);
        CREATE INDEX ayepi_queue_ready ON ayepi_queue(name, visible_at) WHERE lease_token IS NULL;
        INSERT INTO ayepi_queue (name, body, visible_at) VALUES ('default', 'kept', 0);`);
      const q = sqliteQueue(db!);
      sqliteQueue(again!); // a second process finds them there
      expect(q.list()[0]).toMatchObject({ createdAt: 0 }); // filled from visible_at
      q.push('urgent', { priority: 1 });
      expect(bodies(q)).toEqual(['urgent', 'kept']);
      expect(db!.prepare("SELECT name FROM sqlite_master WHERE name = 'ayepi_queue_ready'").all()).toEqual([]);
    } finally {
      file.close();
    }
  });
});

describe('work engine on sqlite', () => {
  it('holds, releases and cancels queued work by tag', async () => {
    const job = defineWork('job', (i: number, ctx) => ctx.result(i));
    const backend = sqliteBackend(memory());
    const w = createWork({ ...backend, work: [job] as const, pollInterval: 10, tags: ({ type }) => [`type:${type}`] });
    try {
      await w.hold('type:job');
      const a = w.enqueue(job(1), { tags: ['batch'] });
      const b = w.enqueue(job(2));
      const cancelled = expect(a.result()).rejects.toThrow(WorkCancelledError);
      while (backend.queue.count({ tags: ['type:job'] }) < 2) {await new Promise((r) => setTimeout(r, 5));}
      expect(await w.cancelQueued({ tags: ['batch'] })).toBe(1);
      await cancelled;
      await w.release('type:job');
      expect(await b.result()).toBe(2);
    } finally {
      await w.stop();
    }
  });
});
