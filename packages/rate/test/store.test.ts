import { describe, it, expect } from 'vitest';
import { memoryStore, type RateLimitRule } from '../src/index';

const fixed: RateLimitRule = { limit: 5, window: 10, algorithm: 'fixed-window' };
const token: RateLimitRule = { limit: 5, window: 10, algorithm: 'token-bucket' };
const sliding: RateLimitRule = { limit: 1, window: 1000, algorithm: 'sliding-window' };
const BUCKET_IDLE = 10 * 60 * 1000;

describe('memoryStore periodic sweep', () => {
  it('prunes expired counters and idle buckets after the sweep interval', async () => {
    const store = memoryStore();
    store.consume('old-counter', fixed, 0, 1); // will be expired (reset at 10) by the time we sweep
    store.consume('idle-bucket', token, 0, 1); // will be idle past BUCKET_IDLE
    // SWEEP_EVERY = 1000 consume calls; hammer with fresh keys to trip the sweep with stale entries present
    for (let i = 0; i < 1001; i++) {
      store.consume(`c${i}`, fixed, BUCKET_IDLE + 5000, 1);
    }
    for (let i = 0; i < 1001; i++) {
      store.consume(`b${i}`, token, BUCKET_IDLE + 5000, 1);
    }
    // after sweeping, the stale 'old-counter' window starts fresh again (allowed)
    expect((await store.consume('old-counter', fixed, BUCKET_IDLE + 6000, 1)).allowed).toBe(true);
  });

  it('honors a tunable sweepEvery / idleMs (bounded memory for high-churn groups)', async () => {
    const store = memoryStore({ sweepEvery: 2, idleMs: 50 });
    const cap1: RateLimitRule = { limit: 1, window: 10, algorithm: 'fixed-window' };
    await store.consume('idle-bucket', token, 0, 1); // #1: a token-bucket that will go idle
    await store.consume('g', cap1, 0, 1); // #2 → sweep at now=0: nothing stale yet
    await store.consume('g', cap1, 0, 1); // #3: 'g' is now at its limit within the window
    await store.consume('z', cap1, 100, 1); // #4 → sweep at now=100: 'g' window elapsed + 'idle-bucket' idle 100>50 → both dropped
    expect((await store.consume('g', cap1, 100, 1)).allowed).toBe(true); // 'g' was swept → fresh window
  });
});

describe('memoryStore sweep keeps what an algorithm still reads', () => {
  it('a sliding window keeps the counter of the previous window across the boundary', async () => {
    const store = memoryStore({ sweepEvery: 1 }); // sweeps on every hit
    expect((await store.consume('s', sliding, 900, 1)).allowed).toBe(true); // window [0, 1000) is full
    // at 1100 the previous window weighs 0.9: 0.9 + 1 > 1 → rejected (dropping `s|0` would have allowed it)
    expect((await store.consume('s', sliding, 1100, 1)).allowed).toBe(false);
    expect((await store.consume('s', sliding, 2500, 1)).allowed).toBe(true); // two windows later it is gone
  });

  it('a drained token bucket is not reset to full by the idle drop before it has refilled', async () => {
    const store = memoryStore({ sweepEvery: 1, idleMs: 50 });
    const daily: RateLimitRule = { limit: 10, window: 86_400_000, algorithm: 'token-bucket' };
    expect((await store.consume('b', daily, 0, 10)).allowed).toBe(true); // drained
    expect((await store.consume('x', daily, 100, 1)).allowed).toBe(true); // a sweep at 100: idle 100 > 50
    expect((await store.consume('b', daily, 200, 1)).allowed).toBe(false); // still drained, not reset to full
    const fast: RateLimitRule = { limit: 2, window: 100, algorithm: 'token-bucket' };
    await store.consume('f', fast, 1000, 2); // drained; full again at 1100, dropped from then (idle 50 < 100)
    await store.consume('y', fast, 1099, 1); // sweep at 1099: kept
    expect((await store.consume('f', fast, 1099, 2)).allowed).toBe(false);
    await store.consume('y', fast, 1300, 1); // sweep at 1300: f dropped; it reads as full, as it would anyway
    expect((await store.consume('f', fast, 1300, 2)).allowed).toBe(true);
  });
});

describe('memoryStore reset', () => {
  it('clears sliding-window sub-keys (the `key|window` buckets)', async () => {
    const store = memoryStore();
    // sliding-window stores under `${key}|${windowStart}` — fill the limit
    expect((await store.consume('s', sliding, 0, 1)).allowed).toBe(true);
    expect((await store.consume('s', sliding, 0, 1)).allowed).toBe(false); // limit 1 reached
    await store.reset?.('s'); // must delete the `s|0` sub-key, not just `s`
    expect((await store.consume('s', sliding, 0, 1)).allowed).toBe(true); // budget restored
  });
});
