/**
 * A socket the server refuses for its credentials (close code `UNAUTHORIZED_CLOSE_CODE`): the transport runs the
 * client's sign-in recovery once (shared with HTTP 401s), reconnects and sends the refused frames again, or fails the
 * waiting calls with a 401 `ApiError`; `FORBIDDEN_CLOSE_CODE` fails them with 403. Queued calls wait across failed
 * connection attempts up to `queueTimeout`, then fail with status 0.
 */
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  spec, middleware, ctx, use, implement, server, client, wsTransport, reject, ApiError,
  FORBIDDEN_CLOSE_CODE, UNAUTHORIZED_CLOSE_CODE, type WebSocketLike, type WsMessageEvent, type WsConn, type WsTransportOptions,
} from '../src/index';

const auth = middleware('auth', { provides: ctx<{ user: string }>() });
const api = spec({
  endpoints: {
    whoami: use(auth).endpoint({ body: z.object({ n: z.number() }), response: z.object({ user: z.string(), n: z.number() }) }),
  },
});

/** The one token the server accepts. */
const VALID = 'fresh';
const app = server(api, [
  implement(api)
    .middleware(auth, async (io) => {
      const url = new URL(io.req.url);
      const token = io.req.headers.get('authorization')?.replace('Bearer ', '') ?? url.searchParams.get('t');
      if (token !== VALID) {throw reject(401, 'UNAUTHORIZED');}
      return io.next({ user: token });
    })
    .handlers({ whoami: ({ user, data }) => ({ user, n: data.n }) }),
]);

/**
 * A WebSocket that authorizes its upgrade like `@ayepi/node`'s `authorize`: a URL token other than {@link VALID}
 * opens, then closes with 4401 before any frame is read (`t=banned` closes 4403 with a reason, `t=mute` without one); `t=down` never
 * connects (an error, then a close). A taken socket is bound to `app.ws`.
 */
class FakeWS implements WebSocketLike {
  static urls: string[] = [];
  static frames: string[] = [];
  /** How long a refused socket stays open before its close (ms). */
  static refuseAfter = 1;
  private readonly listeners = new Map<string, ((ev: WsMessageEvent) => void)[]>();
  private conn: WsConn | null = null;
  private ended = false;
  constructor(readonly url: string) {
    FakeWS.urls.push(url);
    const token = new URL(url.replace(/^ws/, 'http')).searchParams.get('t');
    setTimeout(() => {
      if (token === 'down') {
        this.fire('error', {});
        this.end({});
        return;
      }
      if (token !== VALID) {
        this.fire('open', {});
        setTimeout(() => this.end(token === 'banned' ? { code: FORBIDDEN_CLOSE_CODE, reason: 'no access' } : token === 'mute' ? { code: FORBIDDEN_CLOSE_CODE } : { code: UNAUTHORIZED_CLOSE_CODE, reason: '' }), FakeWS.refuseAfter);
        return;
      }
      this.conn = app.ws.open((frame) => this.fire('message', { data: frame }), new Request(url.replace(/^ws/, 'http')));
      this.fire('open', {});
    }, 1);
  }
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: WsMessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  private fire(type: string, ev: WsMessageEvent) {
    for (const l of this.listeners.get(type) ?? []) {l(ev);}
  }
  private end(ev: WsMessageEvent) {
    if (this.ended) {return;}
    this.ended = true;
    if (this.conn) {app.ws.close(this.conn);}
    this.conn = null;
    this.fire('close', ev);
  }
  /** Close from the server side (as `UpgradeHandler.close` would). */
  kick(code: number) {
    this.end({ code, reason: '' });
  }
  send(data: string) {
    FakeWS.frames.push(data);
    if (this.conn) {void app.ws.message(this.conn, data);}
  }
  close() {
    this.end({ code: 1000 });
  }
}

type Api = typeof api;

interface Setup {
  /** The token the client starts with. */
  readonly token?: string;
  /** What the hook does (count it, maybe fix the token); default: sign in to {@link VALID}. */
  readonly refresh?: (t: { token: string }) => boolean;
  /** Whether the hook reconnects the socket itself on success (default true, like fnloom's). */
  readonly reconnects?: boolean;
  /** HTTP or ws calls (default ws). */
  readonly prefer?: 'http' | 'ws';
  /** Leave the client's `unauthorized` hook out. */
  readonly noHook?: boolean;
  readonly socket?: WsTransportOptions;
}

/** A client with a socket whose token starts stale; the hook signs in again. */
function setup(over: Setup = {}) {
  FakeWS.urls = [];
  FakeWS.frames = [];
  FakeWS.refuseAfter = 1;
  const state = { token: over.token ?? 'stale', hooks: 0 };
  const socket = wsTransport(() => `ws://test/ws?t=${state.token}`, {
    WebSocket: FakeWS, heartbeat: false, whileDisconnected: 'queue', backoff: { initial: 2, jitter: false }, ...over.socket,
  });
  const sdk = client<Api>({
    baseUrl: 'http://test',
    manifest: api,
    fetchImpl: (req) => app.fetch(req),
    headers: (): Readonly<Record<string, string>> => ({ authorization: `Bearer ${state.token}` }),
    ws: socket,
    prefer: over.prefer ?? 'ws',
    ...(over.noHook === true ? {} : {
      unauthorized: async () => {
        state.hooks++;
        await new Promise((r) => setTimeout(r, 5));
        const ok = (over.refresh ?? ((t) => ((t.token = VALID), true)))(state);
        if (ok && over.reconnects !== false) {socket.reconnect();}
        return ok;
      },
    }),
  });
  return { sdk, state, socket };
}

/** A call's outcome: its status (and code) when it failed, 200 when it succeeded. */
const outcome = (p: Promise<unknown>) => p.then(() => ({ status: 200, code: 'OK' }), (e: unknown) => (e instanceof ApiError ? { status: e.status, code: e.code } : { status: -1, code: String(e) }));

describe('wsTransport: a socket refused for its credentials (4401)', () => {
  it('signs in once, reconnects with the new URL and sends the refused calls again; the caller sees no error', async () => {
    const { sdk, state, socket } = setup();
    const [a, b] = await Promise.all([sdk.call('whoami', { n: 1 }), sdk.call('whoami', { n: 2 })]);
    expect([a, b]).toEqual([{ user: VALID, n: 1 }, { user: VALID, n: 2 }]);
    expect(state.hooks).toBe(1);
    expect(FakeWS.urls).toEqual(['ws://test/ws?t=stale', `ws://test/ws?t=${VALID}`]);
    socket.close();
  });

  it('reconnects itself after the recovery when the hook does not', async () => {
    const { sdk, state, socket } = setup({ reconnects: false });
    expect(await sdk.call('whoami', { n: 3 })).toEqual({ user: VALID, n: 3 });
    expect(state.hooks).toBe(1);
    expect(FakeWS.urls).toHaveLength(2);
    socket.close();
  });

  it('fails the waiting calls with a 401 ApiError when the recovery fails, asking once', async () => {
    const { sdk, state, socket } = setup({ refresh: () => false });
    const results = await Promise.all([outcome(sdk.call('whoami', { n: 1 })), outcome(sdk.call('whoami', { n: 2 }))]);
    expect(results).toEqual([{ status: 401, code: 'UNAUTHORIZED' }, { status: 401, code: 'UNAUTHORIZED' }]);
    expect(state.hooks).toBe(1);
    expect(socket.state).toBe('closed');
    // the transport waits for the next use, which tries again (and asks again)
    state.token = VALID;
    expect(await sdk.call('whoami', { n: 4 })).toEqual({ user: VALID, n: 4 });
    socket.close();
  });

  it('a hook that throws counts as a failed recovery', async () => {
    const { sdk, state, socket } = setup({ refresh: () => { throw new Error('boom'); } });
    expect(await outcome(sdk.call('whoami', { n: 1 }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
    expect(state.hooks).toBe(1);
    socket.close();
  });

  it('a refusal right after a recovery that claimed success is final (no second sign-in)', async () => {
    const { sdk, state, socket } = setup({ refresh: () => true }); // says yes, but the token stays stale
    expect(await outcome(sdk.call('whoami', { n: 1 })).then((r) => r.status)).toBe(401);
    expect(state.hooks).toBe(1);
    expect(FakeWS.urls).toHaveLength(2);
    socket.close();
  });

  it('without a client hook the calls fail with 401 at once', async () => {
    const { sdk, socket } = setup({ noHook: true });
    expect(await outcome(sdk.call('whoami', { n: 1 }))).toEqual({ status: 401, code: 'UNAUTHORIZED' });
    expect(FakeWS.urls).toHaveLength(1);
    socket.close();
  });

  it('a bare transport (no client) delivers the 401 frame', async () => {
    FakeWS.urls = [];
    const got: string[] = [];
    const t = wsTransport('ws://test/ws?t=stale', { WebSocket: FakeWS, heartbeat: false });
    t.onMessage((f) => got.push(f));
    t.send(JSON.stringify({ id: 'c1', type: 'whoami', data: { n: 1 } }));
    await vi.waitFor(() => { expect(got).toHaveLength(1); });
    expect(JSON.parse(got[0]!)).toMatchObject({ id: 'c1', $status: 401, $code: 'UNAUTHORIZED', $error: 'unauthorized', $final: true });
    t.close();
  });

  it('an HTTP 401 and a ws 4401 at the same moment share one recovery', async () => {
    const { sdk, state, socket } = setup();
    const [overHttp, overWs] = await Promise.all([sdk.call('whoami', { n: 1 }, { transport: 'http' }), sdk.call('whoami', { n: 2 })]);
    expect([overHttp, overWs]).toEqual([{ user: VALID, n: 1 }, { user: VALID, n: 2 }]);
    expect(state.hooks).toBe(1);
    socket.close();
  });

  it('a recovery that succeeded after the refused socket connected is not run again', async () => {
    const { sdk, state, socket } = setup({ reconnects: false });
    FakeWS.refuseAfter = 40;
    const call = sdk.call('whoami', { n: 2 }); // the socket connects with the stale token…
    expect(await sdk.call('whoami', { n: 1 }, { transport: 'http' })).toEqual({ user: VALID, n: 1 }); // …and HTTP signs in meanwhile
    expect(await call).toEqual({ user: VALID, n: 2 });
    expect(state.hooks).toBe(1);
    socket.close();
  });

  it('queues calls sent while the recovery runs, even under fail-fast', async () => {
    const { sdk, state, socket } = setup({ socket: { whileDisconnected: 'fail' } });
    state.token = VALID;
    expect(await sdk.call('whoami', { n: 0 })).toEqual({ user: VALID, n: 0 }); // connected once: fail-fast applies now
    state.token = 'stale';
    socket.reconnect(); // refused → the recovery runs
    await vi.waitFor(() => { expect(state.hooks).toBe(1); });
    expect(await sdk.call('whoami', { n: 5 })).toEqual({ user: VALID, n: 5 });
    socket.close();
  });

  it('subscription frames on a refused socket replay rather than go out twice', async () => {
    const { socket } = setup();
    FakeWS.refuseAfter = 20;
    const off = socket.onState((st) => {
      if (st !== 'open') {return;}
      off();
      setTimeout(() => socket.send(JSON.stringify({ id: 's1', sub: 'nothing' })), 0); // on the socket about to be refused
    });
    socket.connect();
    await vi.waitFor(() => { expect(FakeWS.urls).toHaveLength(2); expect(socket.state).toBe('open'); });
    expect(FakeWS.frames.filter((f) => f.includes('"sub"'))).toHaveLength(2); // once per socket: sent, then replayed
    socket.close();
  });

  it('a refusal of a socket the server already answered on fails its in-flight calls (outcome unknown)', async () => {
    const { sdk, state, socket } = setup({ token: VALID });
    expect(await sdk.call('whoami', { n: 1 })).toEqual({ user: VALID, n: 1 });
    const sock = vi.spyOn(FakeWS.prototype, 'send').mockImplementationOnce(function (this: FakeWS) {
      queueMicrotask(() => this.kick(UNAUTHORIZED_CLOSE_CODE)); // revoked while the call is in flight
    });
    expect(await outcome(sdk.call('whoami', { n: 2 }))).toEqual({ status: 0, code: 'DISCONNECTED' });
    sock.mockRestore();
    expect(state.hooks).toBe(1);
    socket.close();
  });

  it('frames of calls the server made, sent on a refused socket, are not sent again', async () => {
    const { socket } = setup({ noHook: true });
    socket.onState((s) => {
      if (s === 'open') {socket.send(JSON.stringify({ rid: 'r1', $status: 200 }));}
    });
    socket.connect();
    await vi.waitFor(() => { expect(socket.state).toBe('closed'); });
    expect(FakeWS.frames.filter((f) => f.includes('"rid"'))).toHaveLength(1);
    socket.close();
  });

  it('a close() while the recovery runs ends it', async () => {
    let socket: ReturnType<typeof setup>['socket'] | null = null;
    const made = setup({ refresh: () => (socket?.close(), true), reconnects: false });
    socket = made.socket;
    expect(await outcome(made.sdk.call('whoami', { n: 1 }))).toEqual({ status: 0, code: 'DISCONNECTED' });
    expect(FakeWS.urls).toHaveLength(1);
    expect(made.socket.state).toBe('closed');
  });
});

describe('wsTransport: a socket refused as forbidden (4403)', () => {
  it('fails the waiting calls with 403 and the close reason, without signing in', async () => {
    const { sdk, state, socket } = setup({ token: 'banned' });
    const p = sdk.call('whoami', { n: 1 });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: 'FORBIDDEN', message: 'no access' });
    expect(state.hooks).toBe(0);
    expect(socket.state).toBe('closed');
    socket.close();
  });

  it('says "forbidden" when the close carries no reason', async () => {
    const { sdk, socket } = setup({ token: 'mute' });
    await expect(sdk.call('whoami', { n: 1 })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN', message: 'forbidden' });
    socket.close();
  });
});

describe('wsTransport: queued calls wait across failed connection attempts', () => {
  it('a call queued before the first connection survives refused attempts and goes out once one opens', async () => {
    const { sdk, state, socket } = setup({ token: 'down' });
    const call = sdk.call('whoami', { n: 1 });
    await vi.waitFor(() => { expect(FakeWS.urls.length).toBeGreaterThanOrEqual(3); });
    state.token = VALID;
    expect(await call).toEqual({ user: VALID, n: 1 });
    socket.close();
  });

  it('fails with status 0 once queueTimeout passes', async () => {
    const { sdk, socket } = setup({ token: 'down', socket: { queueTimeout: 40 } });
    const started = Date.now();
    expect(await outcome(sdk.call('whoami', { n: 1 }))).toEqual({ status: 0, code: 'DISCONNECTED' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(FakeWS.urls.length).toBeGreaterThan(1);
    socket.close();
  });

  it('waits as long as the transport tries with queueTimeout: Infinity, and fails when it gives up', async () => {
    const { sdk, socket } = setup({ token: 'down', socket: { queueTimeout: Infinity, maxRetries: 3 } });
    expect(await outcome(sdk.call('whoami', { n: 1 }))).toEqual({ status: 0, code: 'DISCONNECTED' });
    expect(FakeWS.urls).toHaveLength(4);
    expect(socket.state).toBe('closed');
  });

  it('fail-fast fails calls queued before the first connection when an attempt fails', async () => {
    const { sdk, socket } = setup({ token: 'down', socket: { whileDisconnected: 'fail' } });
    expect(await outcome(sdk.call('whoami', { n: 1 }))).toEqual({ status: 0, code: 'DISCONNECTED' });
    expect(FakeWS.urls).toHaveLength(1);
    socket.close();
  });

  it('close() fails the queued calls', async () => {
    const { sdk, socket } = setup({ token: 'down' });
    const call = outcome(sdk.call('whoami', { n: 1 }));
    socket.close();
    expect(await call).toEqual({ status: 0, code: 'DISCONNECTED' });
  });

  it('an abort drops a queued call: it never goes out', async () => {
    const { sdk, state, socket } = setup({ token: 'down' });
    const ac = new AbortController();
    const call = sdk.call('whoami', { n: 1 }, { signal: ac.signal });
    ac.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    state.token = VALID;
    socket.reconnect();
    await vi.waitFor(() => { expect(socket.state).toBe('open'); });
    expect(FakeWS.frames).toEqual([]);
    socket.close();
  });
});
