/**
 * The jail: strikes within a window → a ban, bans that grow and are forgotten, the key bound, and the middleware's
 * `jail` / `banned` options.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { middleware, ctx, spec, implement, server } from '@ayepi/core';
import { rateLimit } from '../src/server';
import { jail, type JailBan } from '../src/index';

const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, go: (ms: number) => { t += ms; } };
};

describe('jail', () => {
  it('bans a key after `strikes` strikes within `within`, then lets it go', () => {
    const c = clock();
    const bans: Array<[string, JailBan]> = [];
    const j = jail({ strikes: 3, within: 1000, ban: 5000, now: c.now, onBan: (k, b) => bans.push([k, b]) });
    expect(j.check('a')).toEqual({ banned: false, retryAfter: 0, until: 0, count: 0, strikes: 0 });
    expect(j.strike('a').banned).toBe(false);
    expect(j.strike('a')).toMatchObject({ banned: false, strikes: 2 });
    const third = j.strike('a');
    expect(third).toMatchObject({ banned: true, retryAfter: 5000, count: 1, strikes: 0 });
    expect(bans).toEqual([['a', { until: c.now() + 5000, length: 5000, count: 1 }]]);
    expect(j.check('b').banned).toBe(false); // keys are separate
    expect(j.banned()).toEqual([{ key: 'a', until: c.now() + 5000, count: 1 }]);
    c.go(2000);
    expect(j.check('a')).toMatchObject({ banned: true, retryAfter: 3000 });
    // strikes while banned don't lengthen the ban
    expect(j.strike('a')).toMatchObject({ banned: true, retryAfter: 3000, strikes: 0 });
    c.go(3000);
    expect(j.check('a')).toMatchObject({ banned: false, retryAfter: 0, until: 0, count: 1 });
    expect(j.banned()).toEqual([]);
  });

  it('starts the strike count over when the window passes', () => {
    const c = clock();
    const j = jail({ strikes: 2, within: 1000, now: c.now });
    j.strike('a');
    c.go(1000);
    expect(j.strike('a')).toMatchObject({ banned: false, strikes: 1 });
  });

  it('grows each ban by `growth` up to `maxBan`, and forgets after `forget`', () => {
    const c = clock();
    const j = jail({ strikes: 1, ban: 1000, growth: 3, maxBan: 5000, forget: 10_000, now: c.now });
    expect(j.strike('a')).toMatchObject({ retryAfter: 1000, count: 1 });
    c.go(1000);
    expect(j.strike('a')).toMatchObject({ retryAfter: 3000, count: 2 });
    c.go(3000);
    expect(j.strike('a')).toMatchObject({ retryAfter: 5000, count: 3 }); // 9000, capped
    c.go(5000 + 9_999);
    expect(j.check('a').count).toBe(3); // still remembered
    c.go(1);
    expect(j.check('a')).toMatchObject({ banned: false, count: 0 }); // forgotten…
    expect(j.size).toBe(0); // …and dropped
    expect(j.strike('a')).toMatchObject({ retryAfter: 1000, count: 1 }); // the first length again
  });

  it('bans on demand, releases, and ignores a throwing onBan', () => {
    const c = clock();
    const j = jail({ now: c.now, onBan: () => { throw new Error('boom'); } });
    expect(j.ban('x')).toMatchObject({ banned: true, retryAfter: 60_000, count: 1 });
    expect(j.ban('x')).toMatchObject({ banned: true, retryAfter: 120_000, count: 2 }); // default growth 2
    j.release('x');
    expect(j.check('x').banned).toBe(false);
    expect(j.size).toBe(0);
  });

  it('keeps at most `maxKeys`, dropping the least recently seen', () => {
    const j = jail({ strikes: 5, maxKeys: 2 });
    j.strike('a');
    j.strike('b');
    j.strike('a'); // a is now the most recent
    j.strike('c'); // b goes
    expect(j.size).toBe(2);
    expect(j.check('b').strikes).toBe(0);
    expect(j.check('a').strikes).toBe(2);
  });

  it('uses Date.now by default', () => {
    const j = jail({ strikes: 1, ban: 60_000 });
    const s = j.strike('k');
    expect(s.until).toBeGreaterThanOrEqual(Date.now());
  });

  it('rejects bad options', () => {
    expect(() => jail({ strikes: 0 })).toThrow(RangeError);
    expect(() => jail({ within: Number.NaN })).toThrow(RangeError);
    expect(() => jail({ ban: -1 })).toThrow(RangeError);
    expect(() => jail({ growth: 0.5 })).toThrow(RangeError);
    expect(() => jail({ growth: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => jail({ maxBan: 0 })).toThrow(RangeError);
    expect(() => jail({ forget: 0 })).toThrow(RangeError);
    expect(() => jail({ maxKeys: 0 })).toThrow(RangeError);
    // a maxBan below the first ban is raised to it
    expect(jail({ strikes: 1, ban: 5000, maxBan: 1000 }).strike('k').retryAfter).toBe(5000);
  });
});

describe('rateLimit middleware with a jail', () => {
  const auth = middleware('auth', { provides: ctx<{ user: { id: string } }>() });
  function makeApp(opts: { banned?: () => Response; j?: ReturnType<typeof jail> } = {}) {
    const j = opts.j ?? jail({ strikes: 2, within: 60_000, ban: 30_000 });
    const limit = rateLimit({ requires: [auth] });
    const api = spec({ endpoints: { hit: limit.endpoint({ response: z.object({ ok: z.boolean() }) }) } });
    const app = server(api, [
      implement(api)
        .middleware(auth, async (io) => io.next({ user: { id: io.req.headers.get('x-user') ?? 'anon' } }))
        .middleware(rateLimit.server(limit, { key: (io) => io.ctx.user.id, limit: 1, window: 60_000, prefix: 'p:', jail: j, banned: opts.banned }))
        .handlers({ hit: () => ({ ok: true }) }),
    ]);
    return { app, j };
  }
  const hit = (app: { fetch(r: Request): Promise<Response> }, user = 'u1') =>
    app.fetch(new Request('http://t/hit', { method: 'POST', headers: { 'x-user': user } }));

  it('strikes each rejection, then refuses the jailed key with the ban as Retry-After', async () => {
    const { app, j } = makeApp();
    expect((await hit(app)).status).toBe(200);
    const first = await hit(app);
    expect(first.status).toBe(429);
    expect(Number(first.headers.get('retry-after'))).toBeLessThanOrEqual(60);
    expect(j.check('p:u1').strikes).toBe(1);
    const jailing = await hit(app); // the second strike jails
    expect(jailing.status).toBe(429);
    expect(jailing.headers.get('retry-after')).toBe('30');
    expect(j.check('p:u1').banned).toBe(true);
    const refused = await hit(app);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('30');
    expect(refused.headers.get('ratelimit-remaining')).toBe('0');
    expect((await hit(app, 'u2')).status).toBe(200); // others are untouched
  });

  it('answers a jailed key with `banned` when given', async () => {
    const { app, j } = makeApp({ banned: () => new Response('gone', { status: 403 }) });
    j.ban('p:u1');
    const r = await hit(app);
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('gone');
  });
});
