/**
 * # @ayepi/rate/server — rate-limit **impl** binder
 *
 * The server half of `@ayepi/rate`: it binds a frontend-safe {@link rateLimit} def
 * to its policy — the key derivation, limit/window, algorithm, store, and the
 * over-limit response. (Rate limiting has no `node:*` deps, so this split is for
 * API symmetry with the other middleware, and to keep the policy/secrets out of a
 * frontend-importable spec.)
 *
 * ```ts
 * import { rateLimit } from '@ayepi/rate/server';
 * implement(api).middleware(rateLimit.server(limit, {
 *   key: (io) => io.ctx.user.id,
 *   // static, or derived per request — e.g. a higher limit for premium users
 *   limit: (io) => (io.ctx.user.plan === 'pro' ? 1000 : 100),
 *   window: 60_000,
 * }));
 * ```
 *
 * @module
 */

import type { AnyMiddleware, BoundMiddleware, ImplFor, MiddlewareIO, StackCtx, Json } from '@ayepi/core';
import { memoryStore, rateLimitResponse, rateLimitHeaders, rateLimit as rateLimitDef, hitCost, DEFAULT_ALGORITHM, DEFAULT_PREFIX } from './index';
import type { Algorithm, Jail, RateKeyIO, RateLimitInfo, RateLimitResult, RateLimitRule, RateLimitStore } from './index';

/** The `requires` chain of a middleware def. */
type ReqOf<M extends AnyMiddleware> = M['__req'];

/** The `io` (request + accumulated, typed context) passed to every per-request option of a bound {@link rateLimit}. */
type KeyIO<M extends AnyMiddleware> = RateKeyIO<StackCtx<ReqOf<M>>>;

/**
 * A per-request option: derive `T` from the rate-limit key {@link RateKeyIO} — the same
 * `(io) => T` shape `key` and `skip` use. `io.ctx` is typed from the def's `requires`.
 */
export type RateKeyFn<M extends AnyMiddleware, T> = (io: KeyIO<M>) => T;

/**
 * A {@link RateLimitServerOptions} field that is either a fixed `T` or resolved **per request**
 * from the key {@link RateKeyIO}. Use a function to vary the policy by caller — e.g. a larger
 * `limit` for a premium plan, a longer `window` for a trusted client.
 */
export type Dynamic<M extends AnyMiddleware, T> = T | RateKeyFn<M, T>;

/** Resolve a {@link Dynamic} option for a request (calls it with `io` when it's a function). */
function resolve<M extends AnyMiddleware, T>(value: T | RateKeyFn<M, T>, io: KeyIO<M>): T {
  return typeof value === 'function' ? (value as RateKeyFn<M, T>)(io) : value;
}

/**
 * Server-side options for binding a {@link rateLimit} def — the limiting policy and
 * response customization, with `key`/`skip`/`message` typed against the def's
 * `requires` context.
 *
 * The rule itself — `limit`, `window`, `algorithm`, `countRejected` — can be a fixed value or
 * a `(io) => T` resolved per request, so limits can differ by caller (plan, tenant, API key).
 * **Resolve these from a stable property of the identity** (the same key should always map to
 * the same `window`/`algorithm`): the store buckets its per-key state by them, so varying
 * `window`/`algorithm` for one key across requests gives inconsistent accounting. Varying only
 * `limit` is always safe. See {@link Dynamic}.
 *
 * @typeParam M - the rate-limit def being bound.
 */
export interface RateLimitServerOptions<M extends AnyMiddleware> {
  /** Derive the rate-limit key from the request context (e.g. `io.ctx.user.id`). */
  readonly key: RateKeyFn<M, string>;
  /** Max requests (or token-bucket capacity) per window — fixed, or per request. */
  readonly limit: Dynamic<M, number>;
  /** Window length in milliseconds (also the token refill period) — fixed, or per request. */
  readonly window: Dynamic<M, number>;
  /** Algorithm (default `'fixed-window'`) — fixed, or per request. */
  readonly algorithm?: Dynamic<M, Algorithm>;
  /**
   * Count requests that are themselves rejected (over-limit) against the limit — fixed, or per
   * request. Default `false`; see {@link RateLimitRule.countRejected}.
   */
  readonly countRejected?: Dynamic<M, boolean>;
  /**
   * What a request costs against the limit — fixed, or per request (default 1). Weight requests to limit by tokens,
   * bytes or money (see `RateHit.cost` in `@ayepi/rate`).
   */
  readonly cost?: Dynamic<M, number>;
  /** Backend store (default an in-process memory store). */
  readonly store?: RateLimitStore;
  /** Key prefix/namespace (default `'rl:'`). */
  readonly prefix?: string;
  /** Over-limit status code (default `429`). */
  readonly status?: number;
  /** Over-limit body — a string, a JSON value, or a function of the limiter info and request. */
  readonly message?: string | Json | ((info: RateLimitInfo, io: KeyIO<M>) => string | Json);
  /** Response headers (draft `RateLimit-*` + `Retry-After` by default; `false` for none; a function for your own). */
  readonly headers?: boolean | ((info: RateLimitInfo) => Record<string, string>);
  /**
   * Also emit the `RateLimit-*` headers on **allowed** (and skipped) responses, not
   * just the over-limit 429 — so every response advertises the caller's remaining
   * budget. Default `false`. Uses the same {@link RateLimitServerOptions.headers}
   * formatting (`Retry-After` is omitted when not rate-limited).
   */
  readonly alwaysHeaders?: boolean;
  /** Bypass the limiter for some requests (e.g. an allow-list). */
  readonly skip?: RateKeyFn<M, boolean>;
  /**
   * What to do when the **store itself errors** (e.g. Redis is down) — `true` serves the
   * request through (as if allowed, full budget); `false` (default) is fail-**closed**: the
   * error propagates, so a store outage rejects requests rather than silently lifting the limit.
   */
  readonly failOpen?: boolean;
  /**
   * Observe a store error. Fires whether or not {@link failOpen} is set (with `failOpen` the
   * request is then allowed; without it the error still propagates). Off by default; it must
   * not throw — if it does, the throw is ignored.
   */
  readonly onError?: (err: unknown) => void;
  /**
   * Escalate repeat offenders (see `jail` in `@ayepi/rate`): every over-limit rejection is a strike against the key,
   * and a key in jail is refused before the store is consulted, with `retryAfter` set to the rest of its ban. The jail
   * sees the same prefixed key the store does, so one jail can serve several limits that share a key space.
   */
  readonly jail?: Jail;
  /**
   * The answer for a key in jail (default: the over-limit response, with `Retry-After` the rest of the ban). Return a
   * different `Response` to close the connection instead (`dropConnection()` from `@ayepi/node`) or to say more.
   */
  readonly banned?: (info: RateLimitInfo, io: KeyIO<M>) => Response;
}

/** Bind a {@link rateLimit} def to its runtime policy. */
function rateLimitServer<M extends AnyMiddleware>(def: M, opts: RateLimitServerOptions<M>): BoundMiddleware<M> {
  const store = opts.store ?? memoryStore();
  const prefix = opts.prefix ?? DEFAULT_PREFIX;
  const message = opts.message;

  // The rule can vary per request; resolve every field from `io` (a plain value is returned as-is).
  const ruleFor = (io: KeyIO<M>): RateLimitRule => ({
    limit: resolve(opts.limit, io),
    window: resolve(opts.window, io),
    algorithm: (opts.algorithm !== undefined ? resolve(opts.algorithm, io) : undefined) ?? DEFAULT_ALGORITHM,
    countRejected: (opts.countRejected !== undefined ? resolve(opts.countRejected, io) : undefined) ?? false,
  });

  const run = async (io: MiddlewareIO<StackCtx<ReqOf<M>>>) => {
    const kio: KeyIO<M> = { req: io.req, ctx: io.ctx };
    const rule = ruleFor(kio);
    // when `alwaysHeaders`, advertise the RateLimit-* headers on allowed/skipped responses too
    const advertise = (info: RateLimitInfo): void => {
      if (!opts.alwaysHeaders) {return;}
      for (const [name, value] of Object.entries(rateLimitHeaders(info, opts.headers))) {io.setHeader(name, value);}
    };
    const fullBudget = (): RateLimitInfo => ({ limit: rule.limit, remaining: rule.limit, reset: 0, retryAfter: 0 });
    if (opts.skip?.(kio)) {
      const skipped = fullBudget();
      advertise(skipped);
      return io.next({ ratelimit: skipped });
    }
    const key = prefix + opts.key(kio);
    const refuse = (info: RateLimitInfo): Response => rateLimitResponse(info, {
      status: opts.status,
      headers: opts.headers,
      // adapt the middleware's (info, io) message into the response helper's (info) form
      message: typeof message === 'function' ? (i) => message(i, kio) : message,
    });
    if (opts.jail) {
      const standing = opts.jail.check(key);
      if (standing.banned) {
        const info: RateLimitInfo = { limit: rule.limit, remaining: 0, reset: standing.retryAfter, retryAfter: standing.retryAfter };
        return opts.banned ? opts.banned(info, kio) : refuse(info);
      }
    }
    const cost = hitCost(opts.cost !== undefined ? resolve(opts.cost, kio) : undefined); // a bad cost is a bug, not a store outage
    let result: RateLimitResult;
    try {
      result = await store.consume(key, rule, Date.now(), cost);
    } catch (err) {
      try {
        opts.onError?.(err);
      } catch {
        /* error reporting must never break the request */
      }
      if (!opts.failOpen) {throw err;} // default: fail-closed — a store outage rejects the request
      const allowed = fullBudget(); // failOpen → serve through as if under the limit
      advertise(allowed);
      return io.next({ ratelimit: allowed });
    }
    const info: RateLimitInfo = {
      limit: result.limit,
      remaining: result.remaining,
      reset: result.reset,
      retryAfter: result.retryAfter,
    };
    if (!result.allowed) {
      const standing = opts.jail?.strike(key);
      // the strike that jails the key answers with the ban's length, so the client is told the real wait
      if (standing?.banned) { return refuse({ ...info, reset: standing.retryAfter, retryAfter: standing.retryAfter }); }
      return refuse(info);
    }
    advertise(info);
    return io.next({ ratelimit: info });
  };

  return { def, impl: run as unknown as ImplFor<M> }; // internal cast: the precise typed run presented as the def's bound impl
}

/**
 * The {@link rateLimit} def factory, augmented with a `.server(def, opts)` binder.
 * Import from `@ayepi/rate/server` in your server entry to bind a def created in a
 * frontend-safe spec.
 */
export const rateLimit = Object.assign(rateLimitDef, { server: rateLimitServer });
