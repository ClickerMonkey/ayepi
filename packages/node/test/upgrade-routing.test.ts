/**
 * Several ayepi apps' sockets on one `http.Server` (`upgradeHandler` + `routeUpgrades`), and closing a socket when
 * its `closeAt` time comes (`EXPIRED_CLOSE_CODE`), so a client reconnects with a fresh credential; a socket refused
 * for its credentials is taken and closed at once (`UNAUTHORIZED_CLOSE_CODE` / `FORBIDDEN_CLOSE_CODE`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { ApiError, client, ctx, endpoint, implement, middleware, reject, server, spec, use, wsTransport } from '@ayepi/core';
import { EXPIRED_CLOSE_CODE, FORBIDDEN_CLOSE_CODE, UNAUTHORIZED_CLOSE_CODE, routeUpgrades, upgradeHandler, type UpgradeHandler } from '../src/index';

/** An app whose one ws call answers with its own name, so a test can tell which app took a socket. */
function named(name: string) {
  const api = spec({ endpoints: { who: endpoint({ ws: 'who', response: z.object({ name: z.string() }) }) } });
  return server(api, [implement(api).handlers({ who: () => ({ name }) })]);
}

const open: Array<{ server: http.Server; handlers: UpgradeHandler[] }> = [];

async function listen(routes: Record<string, UpgradeHandler>): Promise<number> {
  const httpServer = http.createServer();
  routeUpgrades(httpServer, routes);
  open.push({ server: httpServer, handlers: Object.values(routes) });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return (httpServer.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const { server: s, handlers } of open.splice(0)) {
    for (const h of handlers) {
      for (const c of h.sockets.clients) {c.terminate();}
      await new Promise<void>((resolve) => h.sockets.close(() => resolve()));
    }
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

/** Open a socket, ask `who`, and resolve with the answer's name. */
function ask(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('open', () => ws.send(JSON.stringify({ id: '1', type: 'who', data: {} })));
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as { id?: string; data?: { name: string } };
      if (frame.id === '1' && frame.data) {
        resolve(frame.data.name);
        ws.close();
      }
    });
    ws.on('error', reject);
  });
}

/** Resolve with the close code, or 'error' when the upgrade was refused. */
function closeOf(url: string): Promise<number | 'error'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => resolve('error'));
  });
}

describe('routeUpgrades', () => {
  it('hands each path to its own app, on one server', async () => {
    const port = await listen({ '/ws': upgradeHandler(named('browser')), '/link': upgradeHandler(named('systems')) });
    expect(await ask(`ws://127.0.0.1:${port}/ws`)).toBe('browser');
    expect(await ask(`ws://127.0.0.1:${port}/link?x=1`)).toBe('systems');
  });

  it('refuses an upgrade on any other path', async () => {
    const port = await listen({ '/ws': upgradeHandler(named('browser')) });
    expect(await closeOf(`ws://127.0.0.1:${port}/other`)).toBe('error');
  });
});

describe('closeAt', () => {
  it('closes a socket when its time comes, read from the upgrade request', async () => {
    const now = 1_000;
    const handler = upgradeHandler(named('browser'), {
      clock: () => now,
      closeAt: (req) => (new URL(req.url).searchParams.get('token') === 'short' ? now + 30 : undefined),
    });
    const port = await listen({ '/ws': handler });
    const started = Date.now();
    expect(await closeOf(`ws://127.0.0.1:${port}/ws?token=short`)).toBe(EXPIRED_CLOSE_CODE);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('leaves a socket open when closeAt says undefined', async () => {
    const handler = upgradeHandler(named('browser'), { closeAt: () => undefined });
    const port = await listen({ '/ws': handler });
    expect(await ask(`ws://127.0.0.1:${port}/ws`)).toBe('browser');
  });
});

describe('maxPayload, admit and close', () => {
  it('closes a socket that sends a message over maxPayload (1009)', async () => {
    const port = await listen({ '/ws': upgradeHandler(named('browser'), { maxPayload: 64 }) });
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('open', () => ws.send('x'.repeat(1_000)));
      ws.on('close', (c) => resolve(c));
    });
    expect(code).toBe(1009);
  });

  it('answers 429 to an upgrade admit refuses, reading the upgrade request', async () => {
    const handler = upgradeHandler(named('browser'), { admit: (req) => Promise.resolve(new URL(req.url).searchParams.get('ok') === '1') });
    const port = await listen({ '/ws': handler });
    const status = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(undefined));
    });
    expect(status).toBe(429);
    expect(await ask(`ws://127.0.0.1:${port}/ws?ok=1`)).toBe('browser');
  });

  it('answers 429 when the check throws, and admits at once when it says so synchronously', async () => {
    const port = await listen({ '/a': upgradeHandler(named('a'), { admit: () => { throw new Error('boom'); } }), '/b': upgradeHandler(named('b'), { admit: () => true }) });
    expect(await closeOf(`ws://127.0.0.1:${port}/a`)).toBe('error');
    expect(await ask(`ws://127.0.0.1:${port}/b`)).toBe('b');
  });

  it('closes one of its sockets from the server side, with a code', async () => {
    const api = spec({ endpoints: { who: endpoint({ ws: 'who', response: z.object({ name: z.string() }) }) } });
    const app = server(api, [implement(api).handlers({ who: () => ({ name: 'x' }) })]);
    const opened = app.ws.open.bind(app.ws);
    app.ws.open = (send, req) => {
      const conn = opened(send, req);
      setTimeout(() => { handler.close(conn, 4010, 'bye'); }, 0);
      return conn;
    };
    // read only once a socket opens, after this line
    const handler: UpgradeHandler = upgradeHandler(app);
    const port = await listen({ '/ws': handler });
    expect(await closeOf(`ws://127.0.0.1:${port}/ws`)).toBe(4010);
  });
});

describe('refusing a socket for its credentials (close codes, not refused upgrades)', () => {
  /** An app that counts the sockets it opened, so a test can tell a refused socket never became a WsConn. */
  function counted() {
    const app = named('browser');
    const opened = app.ws.open.bind(app.ws);
    const seen = { opens: 0 };
    app.ws.open = (send, req) => {
      seen.opens++;
      return opened(send, req);
    };
    return { app, seen };
  }

  /** Open a socket, send a call at once, and resolve with how it closed and how many frames came back. */
  function refusal(url: string): Promise<{ code: number; reason: string; frames: number }> {
    return new Promise((resolve) => {
      let frames = 0;
      const ws = new WebSocket(url);
      ws.on('open', () => ws.send(JSON.stringify({ id: '1', type: 'who', data: {} })));
      ws.on('message', () => frames++);
      ws.on('close', (code, reason) => resolve({ code, reason: String(reason), frames }));
    });
  }

  it('closes with 4401 when closeAt has already passed at the upgrade, before the socket is opened', async () => {
    const { app, seen } = counted();
    const now = Date.now();
    const port = await listen({ '/ws': upgradeHandler(app, { closeAt: (req) => (new URL(req.url).searchParams.get('token') === 'old' ? now - 1 : now + 60_000), clock: () => now }) });
    expect(await refusal(`ws://127.0.0.1:${port}/ws?token=old`)).toEqual({ code: UNAUTHORIZED_CLOSE_CODE, reason: 'unauthorized', frames: 0 });
    expect(seen.opens).toBe(0);
    expect(await ask(`ws://127.0.0.1:${port}/ws?token=new`)).toBe('browser');
    expect(seen.opens).toBe(1);
  });

  it('authorize: false → 4401, "forbidden" → 4403, a throw → 1011, true → open', async () => {
    const { app, seen } = counted();
    const verdicts: Record<string, () => boolean | 'forbidden' | Promise<boolean | 'forbidden'>> = {
      bad: () => false,
      banned: () => Promise.resolve('forbidden'),
      broken: () => { throw new Error('boom'); },
      good: () => Promise.resolve(true),
    };
    const port = await listen({ '/ws': upgradeHandler(app, { authorize: (req) => verdicts[new URL(req.url).searchParams.get('token') ?? '']!() }) });
    expect(await refusal(`ws://127.0.0.1:${port}/ws?token=bad`)).toEqual({ code: UNAUTHORIZED_CLOSE_CODE, reason: 'unauthorized', frames: 0 });
    expect(await refusal(`ws://127.0.0.1:${port}/ws?token=banned`)).toEqual({ code: FORBIDDEN_CLOSE_CODE, reason: 'forbidden', frames: 0 });
    expect(await refusal(`ws://127.0.0.1:${port}/ws?token=broken`)).toEqual({ code: 1011, reason: 'authorize failed', frames: 0 });
    expect(seen.opens).toBe(0);
    expect(await ask(`ws://127.0.0.1:${port}/ws?token=good`)).toBe('browser');
  });

  it('admit runs first: an upgrade it refuses gets 429 and never reaches authorize', async () => {
    let asked = 0;
    const handler = upgradeHandler(named('browser'), {
      admit: (req) => new URL(req.url).searchParams.get('ok') === '1',
      authorize: () => (asked++, true),
    });
    const port = await listen({ '/ws': handler });
    expect(await closeOf(`ws://127.0.0.1:${port}/ws`)).toBe('error');
    expect(asked).toBe(0);
    expect(await ask(`ws://127.0.0.1:${port}/ws?ok=1`)).toBe('browser');
    expect(asked).toBe(1);
  });

  it('end to end: a client whose token expired while it was away signs in again and its queued calls succeed', async () => {
    let valid = 'fresh';
    const auth = middleware('auth', { provides: ctx<{ user: string }>() });
    const api = spec({ endpoints: { whoami: use(auth).endpoint({ ws: 'whoami', response: z.object({ user: z.string() }) }) } });
    const app = server(api, [
      implement(api)
        .middleware(auth, async (io) => {
          const token = new URL(io.req.url).searchParams.get('access_token');
          if (token !== valid) {throw reject(401, 'UNAUTHORIZED');}
          return io.next({ user: token });
        })
        .handlers({ whoami: ({ user }) => ({ user }) }),
    ]);
    const port = await listen({ '/ws': upgradeHandler(app, { authorize: (req) => new URL(req.url).searchParams.get('access_token') === valid }) });
    const held = { token: 'expired', hooks: 0, refreshes: true };
    const socket = wsTransport(() => `ws://127.0.0.1:${port}/ws?access_token=${held.token}`, { WebSocket, heartbeat: false, whileDisconnected: 'queue' });
    const sdk = client<typeof api>({
      baseUrl: `http://127.0.0.1:${port}`,
      manifest: api,
      headers: () => ({ authorization: `Bearer ${held.token}` }),
      ws: socket,
      prefer: 'ws',
      unauthorized: async () => {
        held.hooks++;
        if (!held.refreshes) {return false;} // the refresh token was refused too
        held.token = valid;
        socket.reconnect();
        return true;
      },
    });
    try {
      expect(await Promise.all([sdk.call('whoami'), sdk.call('whoami')])).toEqual([{ user: 'fresh' }, { user: 'fresh' }]);
      expect(held.hooks).toBe(1);
      // the refresh fails: the waiting call gets a 401, not "unreachable"
      valid = 'rotated';
      held.refreshes = false;
      socket.reconnect();
      const failed = await sdk.call('whoami').catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(ApiError);
      expect(failed).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
      expect(held.hooks).toBe(2);
    } finally {
      socket.close();
    }
  });
});
