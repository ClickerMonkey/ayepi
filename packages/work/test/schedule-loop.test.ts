import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createWork, defineWork, memoryBackend, memoryStore, type Store } from '../src/index';
import { startSchedule, type ScheduleDeps } from '../src/schedule';
import type { ScheduleConfig } from '../src/types';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 2000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) {await wait(5);}
};

/** Every unhandled rejection seen while a test runs — a tick must never produce one. */
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** A store whose `setIfNotExists` throws while `down` is set. */
const flakyStore = (): { store: Store; ctl: { down: boolean; calls: number } } => {
  const mem = memoryStore();
  const ctl = { down: false, calls: 0 };
  const store: Store = {
    ...mem,
    get: (key) => mem.get(key),
    set: (key, v, ttl) => mem.set(key, v, ttl),
    setIfNotExists: (key, v, ttl) => {
      ctl.calls += 1;
      if (ctl.down) {throw new Error('store down');}
      return mem.setIfNotExists(key, v, ttl);
    },
  };
  return { store, ctl };
};

/** A manual clock plus deps for a fast (5ms) tick loop; `fired` records each enqueue, `clock.reads` each clock read. */
const harness = (store: Store, over: Partial<ScheduleDeps> = {}) => {
  const clock = { t: 10_000_000, reads: 0 };
  const fired: unknown[] = [];
  const reports: unknown[] = [];
  const deps: ScheduleDeps = {
    store,
    now: () => (clock.reads++, clock.t),
    enqueueRaw: async (_type, input) => void fired.push(input),
    report: (err) => void reports.push(err),
    prefix: 'p:',
    tick: 5,
    leaseTtl: 90_000,
    ...over,
  };
  return { clock, fired, reports, deps };
};
const t = defineWork('t', (_i: number, ctx) => ctx.void());
/** Wait for the loop's next tick to have read the clock (it computes a pending fire time first thing). */
const nextTick = async (clock: { reads: number }): Promise<void> => {
  const n = clock.reads;
  await until(() => clock.reads > n);
};
/** Fire once per whole second after `from`. */
const everySecond = (run: ScheduleConfig['run']): ScheduleConfig => ({ name: 's', next: (from) => (Math.floor(from / 1000) + 1) * 1000, run });

describe('schedule tick resilience', () => {
  it('a lease call that throws is reported, the occurrence is claimed again on the next tick, and the schedule keeps firing', async () => {
    const { store, ctl } = flakyStore();
    const h = harness(store);
    let n = 0;
    const cancel = startSchedule(everySecond(() => t(++n)), h.deps);
    try {
      ctl.down = true;
      h.clock.t += 1000; // the first occurrence is due while the store is down
      await until(() => h.reports.length >= 2);
      expect(h.fired).toEqual([]);
      expect(String(h.reports[0])).toContain('store down');
      ctl.down = false; // recovers: the same occurrence fires (late), exactly once
      await until(() => h.fired.length === 1);
      await wait(30);
      expect(h.fired).toEqual([1]);
      h.clock.t += 1000; // and the next occurrence fires as usual
      await until(() => h.fired.length === 2);
      expect(h.fired).toEqual([1, 2]);
    } finally {
      cancel();
    }
  });

  it('skips an occurrence whose lease could not be claimed within the lease TTL (a late claim could fire it twice)', async () => {
    const { store, ctl } = flakyStore();
    const h = harness(store, { leaseTtl: 5000 });
    let n = 0;
    const cancel = startSchedule(everySecond(() => t(++n)), h.deps);
    try {
      ctl.down = true;
      h.clock.t += 1000;
      await until(() => h.reports.length >= 1);
      h.clock.t += 6000; // the occurrence is now older than the lease TTL
      ctl.down = false;
      await until(() => h.reports.some((e) => String(e).includes('skipped')));
      await nextTick(h.clock); // the next tick computes the following fire time, before the clock moves
      h.clock.t += 1000;
      await until(() => h.fired.length === 1);
      expect(h.fired).toEqual([1]); // the stale occurrence never fired; the next one did
    } finally {
      cancel();
    }
  });

  it('a throwing run() is reported once per occurrence and the schedule moves on', async () => {
    const h = harness(memoryStore());
    let calls = 0;
    const cancel = startSchedule(
      everySecond(() => {
        calls += 1;
        if (calls === 1) {throw new Error('run failed');}
        return t(calls);
      }),
      h.deps,
    );
    try {
      h.clock.t += 1000;
      await until(() => h.reports.length === 1);
      await wait(30);
      expect(calls).toBe(1); // not retried on every tick
      h.clock.t += 1000;
      await until(() => h.fired.length === 1);
      expect(h.fired).toEqual([2]);
    } finally {
      cancel();
    }
  });

  it('an enqueue that rejects after the lease is won is reported, not unhandled', async () => {
    const h = harness(memoryStore(), { enqueueRaw: () => Promise.reject(new Error('enqueue failed')) });
    const cancel = startSchedule(everySecond(() => t(1)), h.deps);
    try {
      h.clock.t += 1000;
      await until(() => h.reports.length === 1);
      expect(String(h.reports[0])).toContain('enqueue failed');
    } finally {
      cancel();
    }
  });

  it('a next function that throws while advancing is reported and retried on the next tick', async () => {
    const h = harness(memoryStore());
    let throwNext = false;
    const cancel = startSchedule(
      {
        name: 'n',
        next: (from) => {
          if (throwNext) {
            throwNext = false;
            throw new Error('next failed');
          }
          return (Math.floor(from / 1000) + 1) * 1000;
        },
        run: () => t(h.fired.length + 1),
      },
      h.deps,
    );
    try {
      throwNext = true;
      h.clock.t += 1000;
      await until(() => h.reports.length === 1 && h.fired.length === 1);
      expect(String(h.reports[0])).toContain('next failed');
      await nextTick(h.clock); // the next tick computes the following fire time, before the clock moves
      h.clock.t += 1000;
      await until(() => h.fired.length === 2);
      expect(h.fired).toEqual([1, 2]); // the fired occurrence was not fired again
    } finally {
      cancel();
    }
  });

  it('cancelling while a tick is in flight stops the loop', async () => {
    let release!: () => void;
    const gate = new Promise<boolean>((r) => (release = () => r(true)));
    let claiming = false;
    const store: Store = { ...memoryStore(), setIfNotExists: () => ((claiming = true), gate) };
    const h = harness(store);
    const cancel = startSchedule(everySecond(() => t(1)), h.deps);
    h.clock.t += 1000;
    await until(() => claiming); // a tick is in flight, waiting on its lease
    cancel();
    release();
    await wait(30);
    expect(h.fired).toEqual([1]); // the in-flight occurrence completes, then nothing re-arms
  });
});

describe('engine schedule errors', () => {
  it('reports a failing lease call as phase "schedule" and fires once the store recovers', async () => {
    const backend = memoryBackend();
    let down = true;
    const store: Store = {
      ...backend.store,
      setIfNotExists: (key, v, ttl) => {
        if (down && key.includes('sched:')) {
          down = false;
          throw new Error('store down');
        }
        return backend.store.setIfNotExists(key, v, ttl);
      },
    };
    let fired = 0;
    const tick = defineWork('tick', (_i: unknown, ctx) => (fired++, ctx.void()));
    const phases: string[] = [];
    const w = createWork({ work: [tick] as const, ...backend, store, pollInterval: 5, onError: (_e, phase) => phases.push(phase) });
    try {
      const cancel = w.schedule({ name: 'e', next: (n) => n, run: () => tick({}) });
      await until(() => fired >= 1, 3000);
      expect(phases).toContain('schedule');
      expect(fired).toBeGreaterThanOrEqual(1);
      cancel();
    } finally {
      await w.stop();
    }
  });
});
