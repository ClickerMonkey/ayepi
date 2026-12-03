/**
 * The work engine end to end on postgresBackend (PGlite): results, fan-out, retries, groups and cancellation.
 * The multi-replica and concurrency suite runs on a real server in work.integration.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WorkCancelledError, createWork, defineWork } from '@ayepi/work';
import { postgresBackend } from '../src/index';
import { fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const fast = { pollInterval: 5, visibility: 5000, heartbeat: 2000 } as const;

describe('@ayepi/work on postgresBackend', () => {
  it('runs work, fans out, retries and settles the group', async () => {
    let flaky = 0;
    const leaf = defineWork('leaf', (i: { n: number }, ctx) => ctx.result(i.n * 2));
    const shaky = defineWork('shaky', (_i: { n: number }, ctx) => {
      if (++flaky < 2) {throw new Error('first time fails');}
      return ctx.result(flaky);
    });
    const fan = defineWork('fan', (i: { ns: number[] }, ctx) => ctx.queue(i.ns.map((n) => leaf({ n }))).next([shaky({ n: 0 })]));
    const backend = postgresBackend(pool, { prefix: fresh(), queue: { name: 'main' }, store: { sweepEvery: 50 }, pubsub: { poll: 20 } });
    await backend.ready;
    const w = createWork({ work: [leaf, shaky, fan] as const, ...backend, ...fast, retry: { attempts: 3, base: 1, jitter: 0 } });
    try {
      expect(await w.enqueue(leaf({ n: 21 })).result()).toBe(42);
      await w.enqueue(fan({ ns: [1, 2, 3] })).group();
      expect(flaky).toBe(2);
      expect(await backend.queue.size()).toBe(0);
    } finally {
      await w.stop();
      backend.pubsub.close();
    }
  });

  it('cancels a queued item through the postgres store', async () => {
    const later = defineWork('later', (_i: { n: number }, ctx) => ctx.result(1));
    const backend = postgresBackend(pool, { prefix: fresh() });
    const w = createWork({ work: [later] as const, ...backend, ...fast });
    try {
      const h = w.enqueue(later({ n: 1 }), { delay: 60_000 });
      expect(await h.cancel('stop')).toBe(true);
      await expect(h.result()).rejects.toEqual(new WorkCancelledError(h.id, 'stop'));
    } finally {
      await w.stop();
      backend.pubsub.close();
    }
  });

  it('ready rejects when a port failed to migrate', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}kv (key text)`);
    await expect(postgresBackend(pool, { prefix }).ready).rejects.toThrow();
  });
});
