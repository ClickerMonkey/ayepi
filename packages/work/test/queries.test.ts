import { describe, it, expect } from 'vitest';
import { createWork, defineWork, memoryBackend, memoryPubSub, memoryQueue, memoryStore, parseListCursor, prefixEnd, type CancelledWork, type QueueOrder } from '../src/index';

const clock = (start = 1000): { now: () => number; advance(ms: number): void } => {
  let t = start;
  return { now: () => t, advance: (ms) => void (t += ms) };
};

describe('memoryQueue list order and filters', () => {
  const filled = () => {
    const c = clock();
    const q = memoryQueue({ now: c.now });
    q.push('a', { delay: 50 });
    c.advance(1);
    q.push('b', { priority: 2, delay: 90 });
    c.advance(1);
    q.push('c');
    q.push('d', { priority: 2 });
    return { q, c };
  };
  const all = (q: ReturnType<typeof memoryQueue>, order: QueueOrder): string[] => {
    const out: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = q.list({ order, after, limit: 1, bodies: true });
      if (!page.length) {return out;}
      out.push(page[0]!.body!);
      after = page[0]!.cursor;
    }
  };

  it('pages in push, next-in-line and waiting order', () => {
    const { q } = filled();
    expect(all(q, 'id')).toEqual(['a', 'b', 'c', 'd']);
    expect(all(q, 'next')).toEqual(['d', 'b', 'c', 'a']);
    expect(all(q, 'visibleAt')).toEqual(['c', 'd', 'a', 'b']);
    expect(q.list().map((i) => i.createdAt)).toEqual([1000, 1001, 1002, 1002]);
  });

  it('filters by priority and visibility time', () => {
    const { q } = filled();
    expect(q.count({ minPriority: 1 })).toBe(2);
    expect(q.count({ maxPriority: 1 })).toBe(2);
    expect(q.count({ visibleAfter: 1002 })).toBe(2);
    expect(q.count({ visibleBefore: 1050 })).toBe(2);
  });

  it('refuses a cursor of another shape', () => {
    for (const [order, cursor] of [['id', 'x'], ['id', ''], ['next', '1'], ['visibleAt', '1:2:3'], ['id', '1.5']] as const) {
      expect(() => parseListCursor(order, cursor)).toThrow('not a list cursor');
    }
    expect(parseListCursor('next', '2.5:10:3')).toEqual({ priority: 2.5, visibleAt: 10, id: 3 });
  });
});

describe('memoryQueue update and dead letters', () => {
  it('changes an item no worker holds', () => {
    const q = memoryQueue();
    q.push('a', { tags: ['old'] });
    q.push('b');
    const [leased] = q.pop(1, 1000);
    expect(q.update('1', { body: 'x' })).toBe(false);
    expect(q.update('9', { body: 'x' })).toBe(false);
    expect(q.update('2', { body: 'B', tags: ['n', 'n'], priority: 4 })).toBe(true);
    expect(q.list({ bodies: true })[1]).toMatchObject({ body: 'B', tags: ['n'], priority: 4 });
    expect(q.update('2', {})).toBe(true);
    q.fail(leased!);
    expect(q.update('1', { tags: [] })).toBe(true);
    expect(q.list()[0]!.tags).toEqual([]);
  });

  it('priority: false keeps no priority', () => {
    const q = memoryQueue({ priority: false });
    q.push('a');
    q.update('1', { priority: 3 });
    expect(q.list()[0]!.priority).toBe(0);
  });

  it('counts dead letters', () => {
    const q = memoryQueue();
    q.deadLetter!('a', 'x');
    expect(q.deadCount()).toBe(1);
  });
});

describe('memoryStore prefixes', () => {
  it('lists and deletes keys by prefix', () => {
    const c = clock();
    const s = memoryStore({ now: c.now });
    for (const k of ['p:b', 'p:a', 'p:c', 'q:a']) {s.set(k, 'v');}
    s.set('p:gone', 'v', 5);
    c.advance(10);
    expect(s.keys!('p:')).toEqual(['p:a', 'p:b', 'p:c']);
    expect(s.keys!('p:', { limit: 1, after: 'p:a' })).toEqual(['p:b']);
    expect(s.deletePrefix!('p:')).toBe(3);
    expect(s.keys!('')).toEqual(['q:a']);
    expect(() => s.deletePrefix!('')).toThrow('non-empty');
  });

  it('prefixEnd bounds a prefix in code point order', () => {
    expect(prefixEnd('ab')).toBe('ac');
    expect(prefixEnd('a\ud7ff')).toBe('a\ue000');
    expect(prefixEnd('a\u{10ffff}')).toBe('b');
    expect(prefixEnd('\u{10ffff}')).toBeUndefined();
    expect(prefixEnd('')).toBeUndefined();
  });
});

describe('memoryPubSub', () => {
  it('a listener that throws is reported and the rest still hear', () => {
    const errors: unknown[] = [];
    const heard: string[] = [];
    for (const ps of [memoryPubSub({ onError: (e) => errors.push(e) }), memoryPubSub()]) {
      ps.subscribe(() => {
        throw new Error('bad');
      });
      ps.subscribe((m) => heard.push(m));
      void ps.publish('m');
    }
    expect(heard).toEqual(['m', 'm']);
    expect(errors).toHaveLength(1);
  });
});

describe('cancelQueued onRemoved', () => {
  const job = defineWork('job', (_n: number, ctx) => ctx.void());

  it('reports each cancelled item with its input and tags', async () => {
    const backend = memoryBackend();
    const work = createWork({ work: [job] as const, ...backend, autoStart: false });
    const a = work.enqueue('job', 7, { tags: ['run:1'] });
    const failed = expect(a.result()).rejects.toThrow('stop');
    const seen: CancelledWork[] = [];
    await new Promise((r) => setTimeout(r, 5));
    expect(await work.cancelQueued({ tags: ['run:1'] }, { reason: 'stop', onRemoved: (items) => void seen.push(...items) })).toBe(1);
    expect(seen).toMatchObject([{ id: a.id, type: 'job', input: 7, tags: ['run:1'] }]);
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ id: a.id });
    await failed;
    expect(await work.cancelQueued({ tags: ['run:1'] }, { onRemoved: () => { throw new Error('never called'); } })).toBe(0);
    await work.stop();
  });

  it('an input this system cannot decode is undefined, and a throwing callback rejects', async () => {
    const backend = memoryBackend();
    const work = createWork({ work: [job] as const, ...backend, autoStart: false });
    void backend.queue.push(JSON.stringify({ id: 'z', type: 'unknown', groupId: 'g', input: '{not json', queueAt: 0, startAt: 0, attempt: 1 }), { tags: ['t'] });
    const seen: CancelledWork[] = [];
    await expect(
      work.cancelQueued({ tags: ['t'] }, { onRemoved: (items) => { seen.push(...items); throw new Error('host failed'); } }),
    ).rejects.toThrow('host failed');
    expect(seen[0]!.input).toBeUndefined();
    await work.stop();
  });
});
