import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { postgresStore, type PostgresStore } from '../src/index';
import { clock, fresh, litePool, type LitePool } from './helpers';

let pool: LitePool;
beforeAll(async () => void (pool = await litePool()));
afterAll(() => pool.close());

const setup = (sweepEvery?: number): { s: PostgresStore; c: ReturnType<typeof clock>; prefix: string } => {
  const c = clock();
  const prefix = fresh();
  return { s: postgresStore(pool, { prefix, now: c.now, sweepEvery }), c, prefix };
};

describe('postgresStore', () => {
  it('gets, sets, overwrites and deletes', async () => {
    const { s } = setup();
    expect(await s.get('k')).toBeUndefined();
    await s.set('k', 'v1');
    await s.set('k', 'v2');
    expect(await s.get('k')).toBe('v2');
    await s.delete('k');
    expect(await s.get('k')).toBeUndefined();
  });

  it('a ttl expires the key lazily; a set without ttl keeps it', async () => {
    const { s, c } = setup();
    await s.set('t', 'v', 100);
    await s.set('forever', 'v', 0); // 0 means no expiry
    c.advance(99);
    expect(await s.get('t')).toBe('v');
    c.advance(1);
    expect(await s.get('t')).toBeUndefined();
    expect(await s.get('forever')).toBe('v');
  });

  it('setIfNotExists wins once, and takes over an expired key', async () => {
    const { s, c } = setup();
    expect(await s.setIfNotExists('lock', 'a', 100)).toBe(true);
    expect(await s.setIfNotExists('lock', 'b', 100)).toBe(false);
    expect(await s.get('lock')).toBe('a');
    c.advance(100);
    expect(await s.setIfNotExists('lock', 'b')).toBe(true);
    expect(await s.get('lock')).toBe('b');
    c.advance(1_000_000);
    expect(await s.setIfNotExists('lock', 'c')).toBe(false); // no ttl: held until deleted
  });

  it('increment counts from 0, goes negative, restarts an expired key and refreshes the ttl', async () => {
    const { s, c } = setup();
    expect(await s.increment('n', 2)).toBe(2);
    expect(await s.increment('n', -5)).toBe(-3);
    expect(await s.get('n')).toBe('-3');
    expect(await s.increment('e', 1, 100)).toBe(1);
    c.advance(60);
    expect(await s.increment('e', 1, 100)).toBe(2); // ttl restarts
    c.advance(60);
    expect(await s.get('e')).toBe('2');
    c.advance(100);
    expect(await s.increment('e', 5, 100)).toBe(5); // expired: counts from 0
  });

  it('sweeps expired keys every N writes and on demand', async () => {
    const { s, c, prefix } = setup(3);
    await s.set('a', '1', 10);
    await s.set('b', '1', 10);
    c.advance(10);
    const rows = async (): Promise<number> => ((await pool.query(`SELECT count(*)::integer AS n FROM ${prefix}kv`)).rows[0] as { n: number }).n;
    expect(await rows()).toBe(2);
    await s.set('c', '1'); // the third write sweeps first
    expect(await rows()).toBe(1);
    await s.set('d', '1', 10);
    c.advance(10);
    expect(await s.sweep()).toBe(1);
    expect(await s.sweep()).toBe(0);
  });

  it('uses the database clock and the default prefix by default', async () => {
    const s = postgresStore(pool);
    await s.set('k', 'v', 60_000);
    expect(await s.get('k')).toBe('v');
    expect(await s.setIfNotExists('k', 'w', 60_000)).toBe(false);
  });

  it('a fractional ttl rounds up to whole milliseconds; increment takes whole numbers only', async () => {
    const { s, c } = setup();
    await s.set('t', 'v', 10.2);
    c.advance(10);
    expect(await s.get('t')).toBe('v'); // expires at 11
    c.advance(1);
    expect(await s.get('t')).toBeUndefined();
    expect(await s.setIfNotExists('t', 'w', 0.5)).toBe(true);
    expect(await s.increment('n', 3, 99.9)).toBe(3);
    await expect(s.increment('n', 1.5)).rejects.toThrow(new TypeError('postgresStore.increment: by must be a safe integer, got 1.5'));
    await expect(s.increment('n', Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow(TypeError);
    expect(await s.get('n')).toBe('3');
  });

  it('a failed sweep is reported and the write goes through', async () => {
    const errors: unknown[] = [];
    const prefix = fresh();
    const s = postgresStore(pool, { prefix, sweepEvery: 1, onError: (e) => errors.push(e) });
    pool.fail(new RegExp(`DELETE FROM ${prefix}kv WHERE expires_at`));
    await s.set('k', 'v');
    expect(errors).toHaveLength(1);
    expect(await s.get('k')).toBe('v');
    const quiet = postgresStore(pool, { prefix, sweepEvery: 1 });
    pool.fail(new RegExp(`DELETE FROM ${prefix}kv WHERE expires_at`));
    expect(await quiet.increment('n', 1)).toBe(1); // the default onError ignores it
  });

  it('a key revived while the sweep runs survives it', async () => {
    const { s, c } = setup();
    await s.set('k', 'old', 10);
    c.advance(10);
    await Promise.all([s.sweep(), s.set('k', 'new', 1000), s.sweep()]);
    expect(await s.get('k')).toBe('new');
  });

  it('rejects every operation when the migration failed', async () => {
    const prefix = fresh();
    await pool.query(`CREATE TABLE ${prefix}kv (key text)`); // no expires_at: the index cannot be built
    const s = postgresStore(pool, { prefix });
    await expect(s.get('k')).rejects.toThrow();
  });
});
