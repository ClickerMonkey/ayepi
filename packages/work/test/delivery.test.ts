import { describe, it, expect } from 'vitest';
import { createWork, defineWork, memoryQueue, memoryStore, memoryPubSub, type Queue, type Store, type MemoryQueue } from '../src/index';

/**
 * Retries and reschedules move an item onto a fresh message: push the successor, commit it as the
 * live delivery, then ack the current one. These tests fail or "crash" each step and check the item
 * is never lost and its handler never runs on two deliveries.
 */

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) {await wait(5);}
};
const fast = { pollInterval: 5, visibility: 5000, heartbeat: 2000 } as const;

/** A hand-built envelope body for job `x` (what the engine parses out of `PulledWork.body`). */
const envBody = (over: Record<string, unknown>): string =>
  JSON.stringify({ id: 'x', type: 'job', groupId: 'g', input: 'null', queueAt: 0, startAt: 0, attempt: 1, priority: 0, retry: { attempts: 3, base: 0 }, ...over });

/** A memory queue whose push/ack can be made to throw (`failPush`/`failAck` count down). */
const faultyQueue = (): { q: Queue; mem: MemoryQueue; faults: { push: number; ack: number }; fails: number[] } => {
  const mem = memoryQueue();
  const faults = { push: 0, ack: 0 };
  const fails: number[] = [];
  const q: Queue = {
    push: (body, o) => {
      if (faults.push > 0) {
        faults.push -= 1;
        throw new Error('push down');
      }
      return mem.push(body, o);
    },
    pop: (max, vis) => mem.pop(max, vis),
    heartbeat: (p, vis) => mem.heartbeat(p, vis),
    ack: (p) => {
      if (faults.ack > 0) {
        faults.ack -= 1;
        throw new Error('ack down');
      }
      return mem.ack(p);
    },
    fail: (p, delay) => (fails.push(delay ?? 0), mem.fail(p, delay)),
  };
  return { q, mem, faults, fails };
};

/** A memory store whose writes to the live-delivery key can throw (`failLive` counts down) or be slowed (`slowLive` ms). */
const liveStore = (): { store: Store; ctl: { failLive: number; slowLive: number; liveWrites: number } } => {
  const mem = memoryStore();
  const ctl = { failLive: 0, slowLive: 0, liveWrites: 0 };
  const store: Store = {
    ...mem,
    get: (key) => mem.get(key),
    setIfNotExists: (key, v, ttl) => mem.setIfNotExists(key, v, ttl),
    set: async (key, v, ttl) => {
      if (key.startsWith('work:live:')) {
        ctl.liveWrites += 1;
        if (ctl.failLive > 0) {
          ctl.failLive -= 1;
          throw new Error('live down');
        }
        if (ctl.slowLive > 0) {await wait(ctl.slowLive);}
      }
      return mem.set(key, v, ttl);
    },
  };
  return { store, ctl };
};

describe('delivery handoff (retry / reschedule)', () => {
  it('a retry whose push fails hands the item back on its current delivery; it runs again and succeeds', async () => {
    const { q, mem, faults, fails } = faultyQueue();
    const phases: string[] = [];
    const runs: number[] = [];
    const job = defineWork('job', (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {
        faults.push = 1; // the retry's push fails
        throw new Error('boom');
      }
      return ctx.result('ok');
    }, { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store: memoryStore(), pubsub: memoryPubSub(), ...fast, onError: (_e, phase) => phases.push(phase) });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      expect(runs).toEqual([1, 1]); // the failed attempt ran again on the handed-back delivery
      expect(fails).toEqual([0]); // handed back with the retry delay
      expect(phases).toContain('queue');
      await until(() => mem.size() === 0);
      expect(mem.size()).toBe(0);
    } finally {
      await w.stop();
    }
  });

  it('a commit (live write) that fails leaves the current delivery live; the uncommitted successor is dropped once that run ends', async () => {
    const { q, mem, fails } = faultyQueue();
    const { store, ctl } = liveStore();
    const runs: number[] = [];
    const job = defineWork('job', (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {
        ctl.failLive = 1;
        throw new Error('boom');
      }
      return ctx.result('ok');
    }, { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store, pubsub: memoryPubSub(), ...fast });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      await until(() => mem.size() === 0);
      expect(runs).toEqual([1, 1]); // once per delivery that was live — the orphan successor never ran
      expect(mem.size()).toBe(0); // the orphan waited ('early'), then was dropped when the life ended
      expect(fails.length).toBeGreaterThanOrEqual(2); // the hand-back + at least one wait of the orphan
    } finally {
      await w.stop();
    }
  });

  it('an orphan successor is dropped as stale once the live delivery hands off again', async () => {
    const { q, mem } = faultyQueue();
    const { store, ctl } = liveStore();
    const runs: number[] = [];
    const job = defineWork('job', (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {ctl.failLive = 1;} // first handoff never commits
      if (runs.length <= 2) {throw new Error('boom');}
      return ctx.result('ok');
    }, { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store, pubsub: memoryPubSub(), ...fast });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      await until(() => mem.size() === 0);
      expect(runs).toEqual([1, 1, 2]); // attempt 1 again on the live delivery, then its committed retry
      expect(mem.size()).toBe(0);
    } finally {
      await w.stop();
    }
  });

  it('a successor popped before its commit lands waits, then runs', async () => {
    const { q, fails } = faultyQueue();
    const { store, ctl } = liveStore();
    ctl.slowLive = 60; // the commit lands well after the delay-0 successor is visible
    const runs: number[] = [];
    const job = defineWork('job', (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {throw new Error('boom');}
      return ctx.result('ok');
    }, { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store, pubsub: memoryPubSub(), ...fast });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      expect(runs).toEqual([1, 2]);
      expect(fails.length).toBeGreaterThan(0); // the early successor was put back while the commit was in flight
    } finally {
      await w.stop();
    }
  });

  it('an ack that fails after the commit is reported; the redelivered old delivery is dropped, the handler runs once per attempt', async () => {
    const { q, mem, faults } = faultyQueue();
    const phases: string[] = [];
    const runs: number[] = [];
    const job = defineWork('job', async (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {
        faults.ack = 1; // the handoff's ack of this delivery fails → its lease lapses and it is redelivered
        throw new Error('boom');
      }
      await wait(150); // the retry is still running when the old delivery comes back
      return ctx.result('ok');
    }, { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store: memoryStore(), pubsub: memoryPubSub(), pollInterval: 5, visibility: 40, heartbeat: 10, onError: (_e, phase) => phases.push(phase) });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      await until(() => mem.size() === 0);
      expect(runs).toEqual([1, 2]); // the redelivered attempt-1 delivery never ran again
      expect(phases).toContain('queue');
      expect(mem.size()).toBe(0);
    } finally {
      await w.stop();
    }
  });

  it('a reschedule (WorkDelayError) hands off the same way: push, commit, ack', async () => {
    const { q, mem } = faultyQueue();
    const { store, ctl } = liveStore();
    const runs: number[] = [];
    const { WorkDelayError } = await import('../src/index');
    const job = defineWork('job', (_i: unknown, ctx) => {
      runs.push(ctx.attempt);
      if (runs.length === 1) {throw new WorkDelayError({ delay: 0 });}
      return ctx.result('ok');
    });
    const w = createWork({ work: [job] as const, queue: q, store, pubsub: memoryPubSub(), ...fast });
    try {
      expect(await w.enqueue(job({})).result()).toBe('ok');
      expect(runs).toEqual([1, 1]); // same attempt — a reschedule is not a retry
      expect(ctl.liveWrites).toBe(1);
      await until(() => mem.size() === 0);
      expect(mem.size()).toBe(0);
    } finally {
      await w.stop();
    }
  });
});

describe('delivery guard (crash windows)', () => {
  const runFor = async (q: MemoryQueue, store: Store, ms = 120): Promise<string[]> => {
    const ran: string[] = [];
    const job = defineWork('job', (i: { tag: string } | null, ctx) => (ran.push(i?.tag ?? 'first'), ctx.void()), { retry: { attempts: 3, base: 0 } });
    const w = createWork({ work: [job] as const, queue: q, store, pubsub: memoryPubSub(), ...fast });
    try {
      await wait(ms);
    } finally {
      await w.stop();
    }
    return ran;
  };
  /** Push `body` and spend one delivery of it, so its next receive is a redelivery (`attempt` 2). */
  const redelivered = async (q: MemoryQueue, body: string): Promise<void> => {
    await Promise.resolve(q.push(body));
    const [p] = await Promise.resolve(q.pop(1, 1));
    await Promise.resolve(q.fail(p!, 0));
  };

  it('crash after the push, before the commit: the current delivery runs once, the successor waits and is dropped', async () => {
    const q = memoryQueue();
    const store = memoryStore();
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'current' }) })));
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'successor' }), attempt: 2, seq: 1, token: 't1' })));
    expect(await runFor(q, store)).toEqual(['current']);
    expect(q.size()).toBe(0);
  });

  it('crash after the commit, before the ack: the redelivered current delivery is dropped, the successor runs once', async () => {
    const q = memoryQueue();
    const store = memoryStore();
    await redelivered(q, envBody({ input: JSON.stringify({ tag: 'current' }) }));
    await Promise.resolve(store.set('work:live:x:0', '1:t1'));
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'successor' }), attempt: 2, seq: 1, token: 't1' })));
    expect(await runFor(q, store)).toEqual(['successor']);
    expect(q.size()).toBe(0);
  });

  it('a duplicate of a re-pushed delivery with another token (same seq) is stale', async () => {
    const q = memoryQueue();
    const store = memoryStore();
    await Promise.resolve(store.set('work:live:x:0', '2:live'));
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'orphan' }), attempt: 2, seq: 2, token: 'other' })));
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'old' }), attempt: 2, seq: 1, token: 't1' })));
    await Promise.resolve(q.push(envBody({ input: JSON.stringify({ tag: 'live' }), attempt: 3, seq: 2, token: 'live' })));
    expect(await runFor(q, store)).toEqual(['live']);
    expect(q.size()).toBe(0);
  });

  it('a first delivery redelivered with no handoff recorded still runs', async () => {
    const q = memoryQueue();
    const store = memoryStore();
    await redelivered(q, envBody({ input: JSON.stringify({ tag: 'current' }) }));
    expect(await runFor(q, store)).toEqual(['current']);
  });
});
