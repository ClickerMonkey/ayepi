import { describe, it, expect } from 'vitest';
import { sharedListener, type ListenConnection, type ListenMember } from '../src/listener';
import { until, wait } from './helpers';

/** A connection whose queries and arrival the test settles by hand. */
function fake() {
  const opens: { resolve(): void; reject(e: Error): void }[] = [];
  const queries: { text: string; resolve(): void; reject(e: Error): void }[] = [];
  const connections: { closed: boolean }[] = [];
  const open = (): Promise<ListenConnection> =>
    new Promise((resolve, reject) => {
      opens.push({
        reject,
        resolve() {
          const state = { closed: false };
          connections.push(state);
          resolve({
            query: (text) => new Promise((done, fail) => void queries.push({ text, resolve: () => done({ rows: [], rowCount: 0 }), reject: fail })),
            on: () => {},
            close: () => void (state.closed = true),
          });
        },
      });
    });
  return { opens, queries, connections, listener: sharedListener({}, open) };
}

function member(channel: string) {
  const log: string[] = [];
  const m: ListenMember = { channel, maxBackoff: 50, notify: () => {}, up: () => void log.push('up'), down: () => void log.push('down'), error: (e) => void log.push(String(e)) };
  return { m, log };
}

describe('sharedListener', () => {
  it('a connect that fails with another member queued retries once', async () => {
    const f = fake();
    const a = member('a');
    const b = member('b');
    const offA = f.listener.join(a.m);
    const offB = f.listener.join(b.m);
    await until(() => f.opens.length === 1);
    f.opens[0]!.reject(new Error('refused'));
    await until(() => a.log.length === 2 && b.log.length === 2);
    expect(f.opens).toHaveLength(1);
    offA();
    offA(); // leaving twice is nothing
    offB();
    await wait(130);
    expect(f.opens).toHaveLength(1);
  });

  for (const outcome of ['resolve', 'reject'] as const) {
    it(`a LISTEN that ${outcome}s after everyone left is ignored`, async () => {
      const f = fake();
      const a = member('a');
      const off = f.listener.join(a.m);
      await until(() => f.opens.length === 1);
      f.opens[0]!.resolve();
      await until(() => f.queries.length === 1);
      off();
      expect(f.connections[0]!.closed).toBe(true);
      f.queries[0]!.reject(new Error('closed'));
      if (outcome === 'resolve') {f.queries[0]!.resolve();}
      await wait(10);
      expect(a.log).toEqual([]);
    });
  }

  it('a LISTEN answered after the connection was closed changes nothing', async () => {
    const f = fake();
    const a = member('a');
    const off = f.listener.join(a.m);
    await until(() => f.opens.length === 1);
    f.opens[0]!.resolve();
    await until(() => f.queries.length === 1);
    off();
    f.queries[0]!.resolve();
    await wait(10);
    expect(a.log).toEqual([]);
  });

  it('a member that leaves during its LISTEN is not told up, and a late UNLISTEN failure is ignored', async () => {
    const f = fake();
    const stay = member('s');
    const go = member('g');
    const offStay = f.listener.join(stay.m);
    await until(() => f.opens.length === 1);
    f.opens[0]!.resolve();
    await until(() => f.queries.length === 1);
    f.queries[0]!.resolve();
    const offGo = f.listener.join(go.m);
    await until(() => f.queries.length === 2);
    offGo();
    f.queries[1]!.resolve();
    await until(() => f.queries.length === 3); // UNLISTEN "g"
    offStay();
    f.queries[2]!.reject(new Error('closed'));
    await wait(10);
    expect(go.log).toEqual([]);
    expect(stay.log).toEqual(['up']);
  });
});
