import { describe, it, expect } from 'vitest';
import { sqlitePubSub, sqliteQueue, sqliteStore, SqliteTableError } from '../src/index';
import { sqliteRateStore } from '../src/rate';
import { clock, memory, sharedFile, until, wait } from './helpers';

describe('sqliteQueue orders, filters, updates and dead letters', () => {
  it('pages in each order and filters by priority and visibility time', () => {
    const c = clock(1000);
    const q = sqliteQueue(memory(), { now: c.now });
    q.push('a', { delay: 50 });
    c.advance(1);
    q.push('b', { priority: 2.5, delay: 90 });
    c.advance(1);
    q.push('c');
    q.push('d', { priority: 2.5 });
    const all = (order: 'id' | 'next' | 'visibleAt'): string[] => {
      const out: string[] = [];
      let after: string | undefined;
      for (;;) {
        const [item] = q.list({ order, after, limit: 1, bodies: true });
        if (!item) {return out;}
        out.push(item.body!);
        after = item.cursor;
      }
    };
    expect(all('id')).toEqual(['a', 'b', 'c', 'd']);
    expect(all('next')).toEqual(['d', 'b', 'c', 'a']);
    expect(all('visibleAt')).toEqual(['c', 'd', 'a', 'b']);
    expect(q.list().map((i) => i.createdAt)).toEqual([1000, 1001, 1002, 1002]);
    expect(q.count({ minPriority: 1 })).toBe(2);
    expect(q.count({ maxPriority: 1 })).toBe(2);
    expect(q.count({ visibleAfter: 1002 })).toBe(2);
    expect(q.count({ visibleBefore: 1050 })).toBe(2);
  });

  it('updates an item no worker holds', () => {
    const q = sqliteQueue(memory());
    q.push('a');
    q.push('b');
    q.pop(1, 1000);
    expect(q.update('1', { body: 'x' })).toBe(false);
    expect(q.update('nope', {})).toBe(false);
    expect(q.update('2', { body: 'B', tags: ['n', 'n'], priority: 4 })).toBe(true);
    expect(q.update('2', {})).toBe(true);
    expect(q.list({ bodies: true })[1]).toMatchObject({ body: 'B', tags: ['n'], priority: 4 });
    const plain = sqliteQueue(memory(), { priority: false });
    plain.push('a');
    plain.update('1', { priority: 9 });
    expect(plain.list()[0]!.priority).toBe(0);
  });

  it('pages and counts dead letters', () => {
    const q = sqliteQueue(memory());
    for (const b of ['a', 'b', 'c']) {q.deadLetter(b, 'x');}
    const first = q.dead({ limit: 2 });
    expect(first.map((d) => d.body)).toEqual(['a', 'b']);
    expect(q.dead({ after: first[1]!.id }).map((d) => d.body)).toEqual(['c']);
    expect(q.deadCount()).toBe(3);
    expect(() => q.dead({ after: 'x' })).toThrow('dead-letter cursor');
  });
});

describe('sqliteStore prefixes', () => {
  it('lists live keys by page and deletes a prefix', () => {
    const c = clock();
    const s = sqliteStore(memory(), { now: c.now });
    for (const k of ['p:b', 'p:a', 'p:%', 'q:a', 'p']) {s.set(k, 'v');}
    s.set('p:gone', 'v', 5);
    c.advance(10);
    expect(s.keys('p:')).toEqual(['p:%', 'p:a', 'p:b']);
    expect(s.keys('p:', { limit: 1, after: 'p:%' })).toEqual(['p:a']);
    expect(s.deletePrefix('p:')).toBe(4);
    expect(s.keys('')).toEqual(['p', 'q:a']);
    expect(s.keys('\u{10ffff}')).toEqual([]);
    expect(s.deletePrefix('\u{10ffff}')).toBe(0);
    expect(() => s.deletePrefix('')).toThrow('non-empty');
  });
});

describe('sqlite table checks', () => {
  const cases = [
    ['kv', 'key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at TEXT, extra TEXT NOT NULL', (db: ReturnType<typeof memory>) => sqliteStore(db), 'column "expires_at" is TEXT, expected INTEGER; column "extra" is NOT NULL'],
    ['queue', 'id INTEGER PRIMARY KEY, body', (db: ReturnType<typeof memory>) => sqliteQueue(db), 'column "body" is untyped, expected TEXT'],
    ['pubsub', 'id INTEGER PRIMARY KEY', (db: ReturnType<typeof memory>) => sqlitePubSub(db), 'column "origin" is missing'],
    ['rate_bucket', 'key TEXT', (db: ReturnType<typeof memory>) => sqliteRateStore(db), 'column "tokens" is missing'],
  ] as const;

  it.each(cases)('refuses a foreign %s table and leaves it alone', (name, columns, create, message) => {
    const db = memory();
    db.exec(`CREATE TABLE ayepi_${name} (${columns})`);
    const before = db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
    expect(() => create(db)).toThrow(SqliteTableError);
    expect(() => create(db)).toThrow(message);
    expect(db.prepare('SELECT sql FROM sqlite_master ORDER BY name').all()).toEqual(before);
  });
});

describe('sqlitePubSub isolation', () => {
  it('a listener that throws is reported and the rest still hear; a failed poll is reported', async () => {
    const file = sharedFile(2);
    try {
      const errors: unknown[] = [];
      const a = sqlitePubSub(file.dbs[0]!, { poll: 5, onError: (e) => errors.push(e) });
      const b = sqlitePubSub(file.dbs[1]!, { poll: 5, onError: () => { throw new Error('reporting failed too'); } });
      const heard: string[] = [];
      for (const ps of [a, b]) {
        ps.subscribe(() => {
          throw new Error('bad');
        });
        ps.subscribe((m) => heard.push(m));
      }
      a.publish('m');
      await until(() => heard.length === 2);
      expect(errors).toHaveLength(1);
      file.dbs[0]!.exec('DROP TABLE ayepi_pubsub');
      await until(() => errors.length > 1);
      a.close();
      b.close();
      await wait(10);
    } finally {
      file.close();
    }
  });
});
