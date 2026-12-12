/**
 * Integration test against a REAL Redis (spun up with testcontainers — needs
 * Docker). Proves the headline guarantee end-to-end: two @ayepi/core server
 * instances sharing one Redis broker, where an `emit` on instance B is delivered
 * to a WebSocket subscriber connected to instance A.
 *
 * Run with: `pnpm --filter @ayepi/redis test:integration`
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import Redis from 'ioredis';
import { z } from 'zod';
import { spec, endpoint, implement, server, client, type WsConn } from '@ayepi/core';
import { redisBroker, type RedisLike } from '../src/index';
import { record, within } from './settle';

const api = spec({
  endpoints: { noop: endpoint({ response: z.object({ ok: z.boolean() }) }) },
  events: { progress: { params: z.object({ job: z.string() }), data: z.object({ pct: z.number() }) } },
});
const handlers = implement(api).handlers({ noop: () => ({ ok: true }) });

let container: StartedTestContainer | null = null;
const conns: Redis[] = [];
const newClient = (url: string) => {
  const c = new Redis(url, { maxRetriesPerRequest: null });
  conns.push(c);
  return c as unknown as RedisLike; // ioredis Redis satisfies RedisLike structurally
};

let url = '';

beforeAll(async () => {
  try {
    container = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
    url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  } catch (err) {
    if (process.env.AYEPI_REQUIRE_DOCKER) {throw err;} // CI: no Docker is a failure, never a silent skip
    console.warn('[redis integration] Docker not available — skipping:', (err as Error).message);
  }
});

afterAll(async () => {
  for (const c of conns) {c.disconnect();}
  await container?.stop();
});

describe('redisBroker over real Redis', () => {
  it('fans a published message from one broker to another', async (ctx) => {
    if (!container) {return ctx.skip();}
    const a = redisBroker(newClient(url), { subscriber: newClient(url) });
    const b = redisBroker(newClient(url), { subscriber: newClient(url) });
    const { got, heard } = record((l) => b.subscribe(l));
    await within(b.listening, 'b to subscribe'); // Redis confirmed SUBSCRIBE: a publish from now on reaches b
    await a.publish('{"hello":"redis"}');
    await within(heard, 'the message on b');
    expect(got).toEqual(['{"hello":"redis"}']);
  });

  it('delivers an emit on instance B to a ws subscriber on instance A', async (ctx) => {
    if (!container) {return ctx.skip();}
    const brokerA = redisBroker(newClient(url), { subscriber: newClient(url) });
    const brokerB = redisBroker(newClient(url), { subscriber: newClient(url) });
    const appA = server(api, [handlers], { broker: brokerA }); // subscribes to brokerA
    const appB = server(api, [handlers], { broker: brokerB });

    let onMsg: (f: string) => void = () => {};
    let acked: () => void = () => {};
    const subscribed = new Promise<void>((resolve) => (acked = resolve));
    const conn: WsConn = appA.ws.open((f) => {
      const frame = JSON.parse(f) as { $status?: number };
      if (frame.$status === 200) {acked();} // appA's ack of the `sub` frame: the subscriber is registered
      onMsg(f);
    }, new Request('http://t/ws'));
    const sdk = client<typeof api>({
      baseUrl: 'http://t',
      manifest: appA.manifest(),
      fetchImpl: (r) => appA.fetch(r),
      ws: { send: (f) => void appA.ws.message(conn, f), onMessage: (cb) => (onMsg = cb) },
    });

    const got: number[] = [];
    let delivered: () => void = () => {};
    const heard = new Promise<void>((resolve) => (delivered = resolve));
    sdk.on('progress', { job: 'j1' }, (d) => {
      got.push(d.pct);
      delivered();
    });
    await within(subscribed, 'appA to register the ws subscriber');
    await within(brokerA.listening, 'appA to subscribe to Redis');

    // emit on the OTHER instance. Both publish on brokerB's one connection, so Redis delivers them to appA in
    // order: once 77 arrives, the earlier 99 (different params) has already been through appA and dropped.
    appB.emit('progress', { job: 'other' }, { pct: 99 });
    appB.emit('progress', { job: 'j1' }, { pct: 77 });
    await within(heard, 'the event on the ws subscriber');

    expect(got).toEqual([77]);
  });
});
