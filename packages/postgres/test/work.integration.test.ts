/**
 * The work engine on postgresBackend against a REAL Postgres: the conformance run for this backend. Two replicas
 * (each its own pool) share the database: sharding by affinity with cross-replica waits, fan-out across workers with
 * a dependency gate, retries (the retry handoff), deferral, cancellation crossing replicas, and a crashed replica
 * whose in-flight work is redelivered after its lease lapses.
 *
 * Run with: `pnpm --filter @ayepi/postgres test:integration`.
 */
import { describe, it, expect, afterAll, inject } from 'vitest';
import pg from 'pg';
import { WorkCancelledError, WorkDelayError, createWork, defineWork, dependency, type WorkEvent } from '@ayepi/work';
import { postgresBackend, type PostgresBackend } from '../src/index';
import { fresh, until } from './helpers';

const pools: pg.Pool[] = [];
const backends: PostgresBackend[] = [];
/** A replica: its own pool, the shared prefix. */
const replica = (prefix: string): PostgresBackend => {
  const p = new pg.Pool({ connectionString: inject('postgresUrl'), max: 8 });
  p.on('error', () => {});
  pools.push(p);
  const b = postgresBackend(p, { prefix });
  backends.push(b);
  return b;
};
afterAll(async () => {
  for (const b of backends) {b.pubsub.close();}
  await Promise.all(pools.map((p) => p.end()));
});

const fast = { pollInterval: 10, visibility: 5000, heartbeat: 1500 } as const;

describe('@ayepi/work on postgresBackend (two replicas, real server)', () => {
  it('shards by affinity and resolves a cross-replica wait', async () => {
    const prefix = fresh();
    const startedA: string[] = [];
    const startedB: string[] = [];
    const ping = defineWork('ping', (_i: unknown, ctx) => ctx.result('P'));
    const pong = defineWork('pong', (_i: unknown, ctx) => ctx.result('Q'));
    const onStart = (sink: string[]) => (e: WorkEvent) => {
      if (e.kind === 'started') {sink.push(e.type);}
    };
    const a = createWork({ ...replica(prefix), work: [ping, pong] as const, ...fast, accept: (i) => i.type === 'ping', onEvent: onStart(startedA) });
    const b = createWork({ ...replica(prefix), work: [ping, pong] as const, ...fast, accept: (i) => i.type === 'pong', onEvent: onStart(startedB) });
    try {
      expect(await a.enqueue(ping({})).result()).toBe('P');
      expect(await a.enqueue(pong({})).result()).toBe('Q'); // a declines, b runs it, a's waiter resolves
      expect(startedA).toEqual(['ping']);
      expect(startedB).toEqual(['pong']);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('fans work out across replicas, retries, and gates a finalizer on completion', async () => {
    const prefix = fresh();
    const ran = new Map<number, number>();
    const step = defineWork('step', (i: { n: number }, ctx) => {
      ran.set(i.n, (ran.get(i.n) ?? 0) + 1);
      if (i.n % 5 === 0 && ctx.attempt === 1) {throw new Error('flaky');}
      return ctx.result(i.n);
    });
    let finalized = 0;
    const finalize = defineWork('finalize', (_i: unknown, ctx) => {
      finalized++;
      return ctx.void();
    });
    const ba = replica(prefix);
    const a = createWork({ ...ba, work: [step, finalize] as const, ...fast, retry: { attempts: 3, base: 5, jitter: 0.5 } }); // jitter: fractional delays
    const b = createWork({ ...replica(prefix), work: [step, finalize] as const, ...fast, retry: { attempts: 3, base: 5, jitter: 0.5 } });
    try {
      const handles = Array.from({ length: 40 }, (_v, n) => a.enqueue(step({ n })));
      expect(await Promise.all(handles.map((h) => h.result()))).toEqual(Array.from({ length: 40 }, (_v, n) => n));
      for (let n = 0; n < 40; n++) {expect(ran.get(n)).toBe(n % 5 === 0 ? 2 : 1);} // each retry ran exactly once more
      await a.enqueue(dependency({ on: handles.map((h) => h.id), queue: [finalize({})], config: 'all-success', poll: 20 }));
      await until(() => finalized === 1, 10_000);
      await until(async () => (await ba.queue.size()) === 0, 10_000);
      expect(finalized).toBe(1);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('a deferred item runs once, later', async () => {
    const prefix = fresh();
    let runs = 0;
    const later = defineWork('later', (_i: unknown, ctx) => {
      if (++runs === 1) {throw new WorkDelayError({ delay: 200 });}
      return ctx.result(runs);
    });
    const a = createWork({ ...replica(prefix), work: [later] as const, ...fast });
    try {
      const t = Date.now();
      expect(await a.enqueue(later({})).result()).toBe(2);
      expect(Date.now() - t).toBeGreaterThanOrEqual(150);
    } finally {
      await a.stop();
    }
  });

  it('a cancel crosses replicas', async () => {
    const prefix = fresh();
    let started = 0;
    const hold = defineWork('hold', async (_i: { n: number }, ctx) => {
      started++;
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      return ctx.void();
    });
    const pa = replica(prefix);
    const producer = createWork({ work: [hold] as const, ...pa, ...fast, autoStart: false });
    const worker = createWork({ work: [hold] as const, ...replica(prefix), ...fast });
    try {
      const h = producer.enqueue(hold({ n: 1 }));
      await until(() => started === 1);
      await until(async () => (await pa.store.get(`work:state:${h.id}`))?.includes('running') === true);
      expect(await producer.cancel(h.id)).toBe(true);
      await expect(h.result()).rejects.toBeInstanceOf(WorkCancelledError);
    } finally {
      await producer.stop();
      await worker.stop();
    }
  });

  it('work in flight on a replica that dies is redelivered elsewhere once its lease lapses', async () => {
    const prefix = fresh();
    let runs = 0;
    const attempts: number[] = [];
    const job = defineWork('job', async (_i: { n: number }, ctx) => {
      runs++;
      attempts.push(ctx.attempt);
      if (runs === 1) {await new Promise(() => {});} // the first replica hangs mid-run and is abandoned
      return ctx.result(runs);
    });
    const crashed = createWork({ work: [job] as const, ...replica(prefix), pollInterval: 10, visibility: 300, heartbeat: 60_000 });
    const h = crashed.enqueue(job({ n: 1 }));
    await until(() => runs === 1);
    void crashed.stop(); // stops polling; the hung run never acks or heartbeats, so its lease lapses
    const survivor = createWork({ work: [job] as const, ...replica(prefix), ...fast });
    try {
      expect(await h.result()).toBe(2);
      expect(runs).toBe(2);
    } finally {
      await survivor.stop();
    }
  });
});
