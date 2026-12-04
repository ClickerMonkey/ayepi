import { describe, it, expect, afterEach } from 'vitest';
import { createWork, defineWork, memoryBackend, memoryQueue, WorkCancelledError, WorkDelayError } from '../src/index';
import type { Backend, MemoryQueue, PushOptions, Queue, WorkEvent, WorkSystem } from '../src/index';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) {throw new Error('timed out');}
    await wait(5);
  }
}
const clock = (): { now: () => number; advance(ms: number): void } => {
  let t = 1000;
  return { now: () => t, advance: (ms) => void (t += ms) };
};
const systems: WorkSystem<never>[] = [];
const track = <S>(s: S): S => (systems.push(s as WorkSystem<never>), s);
afterEach(async () => void (await Promise.all(systems.splice(0).map((s) => s.stop()))));

describe('memoryQueue priority', () => {
  it('leases higher priority first, push order within a priority', () => {
    const q = memoryQueue();
    q.push('low', { priority: -1 });
    q.push('a');
    q.push('high', { priority: 5 });
    q.push('b');
    q.push('nan', { priority: Number.NaN });
    expect(q.pop(10, 1000).map((p) => p.body)).toEqual(['high', 'a', 'b', 'nan', 'low']);
  });

  it('priority: false keeps push order', () => {
    const q = memoryQueue({ priority: false });
    q.push('a');
    q.push('high', { priority: 5 });
    expect(q.pop(10, 1000).map((p) => p.body)).toEqual(['a', 'high']);
    expect(q.list()[1]!.priority).toBe(0);
  });
});

describe('memoryQueue tags, holds and queries', () => {
  it('merges classifier and pushed tags', () => {
    const q = memoryQueue({ classify: (body) => [`body:${body}`, 'x'] });
    q.push('a', { tags: ['x', 'y'] });
    expect(q.list()[0]!.tags).toEqual(['x', 'y', 'body:a']);
  });

  it('held items are not leased, spend nothing, and come back on release', () => {
    const c = clock();
    const q = memoryQueue({ now: c.now });
    q.push('a', { tags: ['job:1'] });
    q.push('b');
    q.hold('job:1', { by: 'me' });
    c.advance(5);
    q.hold('job:1', { by: 'you' });
    q.hold('another');
    expect(q.holds()).toEqual([{ tag: 'another', createdAt: 1005 }, { tag: 'job:1', info: { by: 'you' }, createdAt: 1000 }]);
    expect(q.pop(5, 100).map((p) => p.body)).toEqual(['b']);
    q.release('job:1');
    q.release('never-held');
    expect(q.pop(5, 100)).toMatchObject([{ body: 'a', attempt: 1 }]);
  });

  it('a held lapsed lease is not redelivered until released', () => {
    const c = clock();
    const q = memoryQueue({ now: c.now });
    q.push('a', { tags: ['t'] });
    q.pop(1, 100);
    q.hold('t');
    c.advance(100);
    expect(q.pop(1, 100)).toEqual([]);
    q.release('t');
    expect(q.pop(1, 100)).toMatchObject([{ attempt: 2 }]);
  });

  it('counts, lists and removes by tag and lease state', () => {
    const c = clock();
    const q = memoryQueue({ now: c.now });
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
      { id: '1', tags: ['type:x', 'run:1'], priority: 2, attempt: 1, leased: true, visibleAt: 1100, createdAt: 1000, cursor: '1' },
      { id: '2', tags: ['type:y', 'run:1'], priority: 0, attempt: 0, leased: false, visibleAt: 1000, createdAt: 1000, cursor: '2' },
    ]);
    expect(q.list({ after: page[1]!.id, bodies: true }).map((i) => i.body)).toEqual(['c', 'd']);
    expect(q.remove({ tags: ['run:1'] })).toEqual([{ id: '2', body: 'b', tags: ['type:y', 'run:1'] }]); // the leased one stays
    expect(q.remove({ tags: ['run:1'] })).toEqual([]);
    c.advance(100); // the lease lapses: removable, and its spent delivery is counted
    expect(q.list({ tags: ['run:1'] })[0]).toMatchObject({ attempt: 1, leased: false, visibleAt: 1100 });
    expect(q.remove({ anyTag: ['type:x'], limit: 1 }).map((i) => i.body)).toEqual(['a']);
    q.ack(leased!); // the stale holder changes nothing
    expect(q.count()).toBe(2);
  });

  it('remove needs a tag', () => {
    const q = memoryQueue();
    q.push('a');
    expect(() => q.remove({})).toThrow('tag filter');
    expect(() => q.remove({ tags: [] })).toThrow('tag filter');
    expect(q.remove({ anyTag: [] })).toEqual([]);
  });

  it('persists priority, tags, holds and ids across a restart', () => {
    const files = new Map<string, string>();
    const fs = { readFile: (p: string) => files.get(p), writeFile: (p: string, d: string) => void files.set(p, d), rename: (a: string, b: string) => void files.set(b, files.get(a)!), mkdir: () => {} };
    const q = memoryQueue({ file: 'q.json', fs });
    q.push('a', { tags: ['t'] });
    q.push('b', { priority: 3 });
    q.hold('t');
    const again = memoryQueue({ file: 'q.json', fs });
    expect(again.holds().map((h) => h.tag)).toEqual(['t']);
    again.push('c');
    expect(again.list().map((i) => i.id)).toEqual(['1', '2', '3']);
    expect(again.pop(5, 100).map((p) => p.body)).toEqual(['b', 'c']);
    again.release('t');
    expect(memoryQueue({ file: 'q.json', fs }).holds()).toEqual([]);
  });

  it('numbers the items of a file written without ids', () => {
    const files = new Map([['q.json', JSON.stringify({ items: [{ body: 'a', visibleAt: 0, attempt: 0 }, { body: 'b', visibleAt: 0, attempt: 0 }], dead: [] })]]);
    const q = memoryQueue({ file: 'q.json', fs: { readFile: (p) => files.get(p), writeFile: () => {}, rename: () => {}, mkdir: () => {} } });
    expect(q.list().map((i) => i.id)).toEqual(['1', '2']);
  });
});

describe('work engine: priority and tags', () => {
  const recording = (): { backend: Backend; pushes: (PushOptions | undefined)[] } => {
    const backend = memoryBackend();
    const pushes: (PushOptions | undefined)[] = [];
    const queue = backend.queue as MemoryQueue;
    const push = queue.push.bind(queue);
    queue.push = (body, o) => (pushes.push(o), push(body, o));
    return { backend, pushes };
  };

  it('tells the queue priority and tags; children inherit instance tags, not type tags', async () => {
    const { backend } = recording();
    const child = defineWork('child', (_i: null, ctx) => ctx.void(), { priority: 1 });
    const parent = defineWork('parent', (_i: null, ctx) => ctx.queue(child(null), { tags: ['step:2'] }), { tags: ['heavy'], options: () => ({ tags: ['computed'] }) });
    const w = track(createWork({ ...backend, work: [parent, child] as const, autoStart: false, tags: ({ type }) => [`type:${type}`] }));
    const q = backend.queue as MemoryQueue;
    w.enqueue(parent(null), { tags: ['run:1'], priority: 4 });
    await until(() => q.count() === 1);
    expect(q.list()[0]).toMatchObject({ priority: 4, tags: ['heavy', 'type:parent', 'computed', 'run:1'] });
    w.start();
    await until(() => q.count() === 0);
  });

  it('inherited tags reach children, dependents and retries', async () => {
    const { backend, pushes } = recording();
    let tries = 0;
    const leaf = defineWork('leaf', (_i: null, ctx) => {
      if (++tries === 1) {throw new Error('once');}
      return ctx.void();
    });
    const after = defineWork('after', (_i: null, ctx) => ctx.result('done'));
    const root = defineWork('root', (_i: null, ctx) => ctx.queue(leaf(null)).next(after(null)), { tags: ['rootOnly'] });
    const w = track(createWork({ ...backend, work: [root, leaf, after] as const, pollInterval: 5, retry: { base: 1 } }));
    await w.enqueue(root(null), { tags: ['run:7'] }).group();
    expect(pushes.length).toBeGreaterThanOrEqual(5); // root, leaf, dependency, leaf retry, after
    expect(pushes.every((o) => o!.tags!.includes('run:7'))).toBe(true);
    expect(pushes.filter((o) => o!.tags!.includes('rootOnly'))).toHaveLength(1);
  });

  it('a skipQueue retry carries its tags', async () => {
    const { backend, pushes } = recording();
    let tries = 0;
    const job = defineWork('job', (_i: null, ctx) => {
      if (++tries === 1) {throw new Error('once');}
      return ctx.result(1);
    }, { skipQueue: true });
    const w = track(createWork({ ...backend, work: [job] as const, pollInterval: 5, retry: { base: 1 } }));
    expect(await w.enqueue(job(null), { tags: ['t'] }).result()).toBe(1);
    expect(pushes[0]!.tags).toEqual(['t']);
  });

  it('hold pauses work and release wakes an idle worker at once', async () => {
    const ran: string[] = [];
    const job = defineWork('job', (i: string, ctx) => (ran.push(i), ctx.result(i)));
    const w = track(createWork({ work: [job] as const, pollInterval: 60_000, autoStart: false }));
    await w.hold('paused', 'maintenance');
    expect(await w.holds()).toMatchObject([{ tag: 'paused', info: 'maintenance' }]);
    const held = w.enqueue(job('held'), { tags: ['paused'] });
    const free = w.enqueue(job('free'));
    await until(() => (w.backend.queue as MemoryQueue).count() === 2);
    w.start();
    await free.result();
    expect(ran).toEqual(['free']);
    await wait(20); // the loop is napping out its long poll interval
    await w.release('paused');
    expect(await held.result()).toBe('held');
  });

  it('holds span every queue that supports them', async () => {
    const plain: Queue = { push: () => {}, pop: () => [], heartbeat: () => {}, ack: () => {}, fail: () => {} };
    const own = memoryQueue();
    const a = defineWork('a', (_i: null, ctx) => ctx.void(), { queue: own });
    const b = defineWork('b', (_i: null, ctx) => ctx.void(), { queue: plain });
    const w = track(createWork({ work: [a, b] as const, autoStart: false }));
    await w.hold('z');
    await w.hold('a');
    expect(own.holds().map((h) => h.tag)).toEqual(['a', 'z']);
    expect((await w.holds()).map((h) => h.tag)).toEqual(['a', 'z']);
    await w.release('z');
    expect((await w.holds()).map((h) => h.tag)).toEqual(['a']);
  });

  it('rejects when no queue supports the operation', async () => {
    const queue: Queue = { push: () => {}, pop: () => [], heartbeat: () => {}, ack: () => {}, fail: () => {} };
    const w = track(createWork({ queue, autoStart: false }));
    await expect(w.hold('t')).rejects.toThrow('supports "hold"');
    await expect(w.release('t')).rejects.toThrow('supports "release"');
    await expect(w.holds()).rejects.toThrow('supports "holds"');
    await expect(w.cancelQueued({ tags: ['t'] })).rejects.toThrow('supports "remove"');
    await expect(w.cancelQueued({})).rejects.toThrow('tag filter');
  });
});

describe('work engine: cancelQueued', () => {
  const job = defineWork('job', (i: number, ctx) => ctx.result(i));

  it('cancels queued items: results reject, groups settle, events fire', async () => {
    const events: WorkEvent[] = [];
    const w = track(createWork({ work: [job] as const, autoStart: false, pollInterval: 5, onEvent: (e) => events.push(e) }));
    const a = w.enqueue(job(1), { tags: ['batch'] });
    const b = w.enqueue(job(2), { tags: ['batch'], delay: 60_000 });
    const c = w.enqueue(job(3));
    const results = Promise.allSettled([a.result(), b.result()]);
    await until(() => (w.backend.queue as MemoryQueue).count() === 3);
    expect(await w.cancelQueued({ tags: ['batch'] }, 'stop')).toBe(2);
    for (const r of await results) {expect(r.status === 'rejected' && r.reason instanceof WorkCancelledError).toBe(true);}
    await a.group();
    expect(events.filter((e) => e.kind === 'cancelled')).toHaveLength(2);
    expect(await w.cancelQueued({ tags: ['batch'] })).toBe(0);
    w.start();
    expect(await c.result()).toBe(3);
  });

  it('works through many batches', async () => {
    const w = track(createWork({ work: [job] as const, autoStart: false }));
    for (let i = 0; i < 1001; i++) {w.enqueue(job(i), { tags: ['many'] });}
    const q = w.backend.queue as MemoryQueue;
    await until(() => q.count() === 1001);
    expect(await w.cancelQueued({ anyTag: ['many'] })).toBe(1001);
    expect(q.count()).toBe(0);
  });

  it('drops unreadable bodies, finished lives and superseded deliveries without counting them', async () => {
    const backend = memoryBackend();
    const q = backend.queue as MemoryQueue;
    const w = track(createWork({ ...backend, work: [job] as const, autoStart: false }));
    const handle = w.enqueue(job(1), { tags: ['t'] });
    await until(() => q.count() === 1);
    const body = q.list({ bodies: true })[0]!.body!;
    const env = JSON.parse(body) as { id: string; queueAt: number };
    q.push('not json', { tags: ['t'] });
    await backend.store.set(`work:live:${env.id}:${env.queueAt}`, '1:abc'); // a committed successor supersedes it
    expect(await w.cancelQueued({ tags: ['t'] })).toBe(0);
    await backend.store.delete!(`work:live:${env.id}:${env.queueAt}`);
    q.push(body, { tags: ['t'] });
    await backend.store.set(`work:end:${env.id}:${env.queueAt}`, 'success');
    expect(await w.cancelQueued({ tags: ['t'] })).toBe(0);
    expect(q.count()).toBe(0);
    await handle.cancel();
  });

  it('puts an item back when ending it fails, and a worker then ends it cancelled', async () => {
    const backend = memoryBackend();
    const q = backend.queue as MemoryQueue;
    let broken = false;
    const set = backend.store.set.bind(backend.store);
    backend.store.set = (k, v, ttl) => {
      if (broken && k.includes(':cancelled')) {throw new Error('store down');}
      return set(k, v, ttl);
    };
    const w = track(createWork({ ...backend, work: [job] as const, autoStart: false, pollInterval: 5 }));
    const handle = w.enqueue(job(1), { tags: ['t'] });
    await until(() => q.count() === 1);
    broken = true;
    await expect(w.cancelQueued({ tags: ['t'] })).rejects.toThrow('store down');
    expect(q.count({ tags: ['t'] })).toBe(1);
    broken = false;
    w.start();
    await until(() => q.count() === 0);
    await handle.cancel();
  });

  it('reports a put-back that fails too', async () => {
    const backend = memoryBackend();
    const q = backend.queue as MemoryQueue;
    const errors: unknown[] = [];
    const w = track(createWork({ ...backend, work: [job] as const, autoStart: false, onError: (e) => errors.push(e) }));
    w.enqueue(job(1), { tags: ['t'] });
    await until(() => q.count() === 1);
    backend.store.get = () => {
      throw new Error('store down');
    };
    q.push = () => {
      throw new Error('queue down');
    };
    await expect(w.cancelQueued({ tags: ['t'] })).rejects.toThrow('store down');
    expect(String(errors[0])).toContain('queue down');
  });

  it('a deferred item keeps its priority and tags', async () => {
    const backend = memoryBackend();
    const q = backend.queue as MemoryQueue;
    const later = defineWork('later', (_i: null, ctx): ReturnType<typeof ctx.void> => {
      void ctx;
      throw new WorkDelayError({ delay: 60_000 });
    });
    const w = track(createWork({ ...backend, work: [later] as const, pollInterval: 5 }));
    const handle = w.enqueue(later(null), { tags: ['t'], priority: 2 });
    await until(() => q.count({ visible: false, leased: false }) === 1);
    expect(q.list()[0]).toMatchObject({ tags: ['t'], priority: 2 });
    expect(await w.cancelQueued({ tags: ['t'] })).toBe(1);
    await handle.group();
  });
});
