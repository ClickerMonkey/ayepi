/**
 * # @ayepi/rate
 *
 * Rate-limiting middleware for ayepi. {@link rateLimit} builds a middleware that
 * derives a **key from the request context** (e.g. the authenticated user, an IP,
 * an API token), checks it against a **store + algorithm**, and — when the limit
 * is exceeded — **short-circuits with a 429 `Response`** (which also maps to a ws
 * error frame). Successful requests expose `ratelimit` info in the handler
 * context.
 *
 * ```ts
 * // shared.ts (frontend-safe): the def declares what it contributes
 * import { rateLimit } from '@ayepi/rate'
 * const limit = rateLimit({ requires: [auth] })          // provides { ratelimit }
 * spec({ endpoints: { ...limit.group({ … }) } })
 *
 * // server.ts: bind the policy (key, limit, window, store)
 * import { rateLimit } from '@ayepi/rate/server'
 * implement(api).middleware(rateLimit.server(limit, {
 *   key: (io) => io.ctx.user.id,                          // io.ctx.user typed via `requires: [auth]`
 *   limit: 100,
 *   window: 60_000,
 *   algorithm: 'sliding-window',
 * }))
 * ```
 *
 * - **Pluggable store** — in-memory by default ({@link memoryStore}); pass a
 *   distributed store (see `@ayepi/rate/redis`) to limit across instances.
 * - **Algorithms** — `fixed-window`, `sliding-window`, `token-bucket`.
 * - **Customizable response** — status, message (text or JSON), and headers
 *   (draft `RateLimit-*` + `Retry-After` by default, or your own).
 *
 * @module
 */

import { middleware, ctx } from '@ayepi/core';
import type { AnyMiddleware, Json, MaybePromise, MiddlewareDef } from '@ayepi/core';
import { unlimitedDoer, type Doer, type DoerTaskOptions } from '@ayepi/core/doer';

/* ---- tunable constants ---- */
/** Default over-limit HTTP status. */
const DEFAULT_STATUS = 429;
/** Default key namespace. */
export const DEFAULT_PREFIX = 'rl:';
/** Default algorithm. */
export const DEFAULT_ALGORITHM: Algorithm = 'fixed-window';
/** What one hit costs when no cost is given: one request. */
export const DEFAULT_COST = 1;
/** Milliseconds per second — `Retry-After` / `RateLimit-Reset` are expressed in seconds. */
const MS_PER_SECOND = 1000;
/** Amortized cleanup: sweep expired in-memory entries once every this many `consume` calls. */
const SWEEP_EVERY = 1000;
/** Keep an idle in-memory token bucket at least this long; it is never dropped before it has refilled to full. */
const BUCKET_IDLE_MS = 10 * 60 * 1000;

/** The rate-limiting algorithm. */
export type Algorithm = 'fixed-window' | 'sliding-window' | 'token-bucket';

/** Limiter state for one key, exposed to handlers (via `ctx.ratelimit`) and response headers. */
export interface RateLimitInfo {
  /** The configured limit for the window, in cost units (requests by default). */
  readonly limit: number;
  /**
   * Cost units remaining before the limit is hit. Whole units for `sliding-window` and `token-bucket` (rounded down);
   * exact for `fixed-window`.
   */
  readonly remaining: number;
  /** Milliseconds until the window/bucket resets. */
  readonly reset: number;
  /** Milliseconds to wait before retrying (0 when allowed). */
  readonly retryAfter: number;
}

/** A store's decision for one key. */
export interface RateLimitResult extends RateLimitInfo {
  /** Whether this request is within the limit. */
  readonly allowed: boolean;
}

/** The rule a store evaluates a key against. */
export interface RateLimitRule {
  readonly limit: number;
  readonly window: number;
  readonly algorithm: Algorithm;
  /**
   * Whether a request that is **itself rejected** (over the limit) still counts
   * against the limit. Default `false` — rejected requests are not recorded, so a
   * client cannot extend its own block by continuing to hammer the endpoint. Set
   * `true` for the stricter behavior where every attempt consumes budget.
   * (No effect on `token-bucket`, which never charges a request it can't admit.)
   */
  readonly countRejected?: boolean;
}

/**
 * Pluggable backend that atomically records a hit and decides the outcome.
 * Implementing the algorithm in the store keeps it correct across instances
 * (the in-memory store is single-process; `@ayepi/rate/redis` is distributed).
 */
export interface RateLimitStore {
  /**
   * Record a hit of weight `cost` for `key` under `rule` at time `now` (ms) and return the decision. The hit is
   * allowed when the window's total plus `cost` stays within `rule.limit` (for `token-bucket`: when the bucket
   * holds `cost` tokens). A cost of `0` records nothing and reports the current state.
   */
  consume(key: string, rule: RateLimitRule, now: number, cost: number): MaybePromise<RateLimitResult>;
  /** Clear all state for `key` (optional). */
  reset?(key: string): MaybePromise<void>;
}

/** The argument passed to `key`/`skip`/`message` — the request plus accumulated context. */
export interface RateKeyIO<Ctx extends object> {
  readonly req: Request;
  readonly ctx: Ctx;
}

/** Configuration for a standalone {@link limiter} — the base of {@link RateLimitOptions}. */
export interface LimiterOptions {
  /** Max requests (or token-bucket capacity) per window. */
  readonly limit: number;
  /** Window length in milliseconds (also the token refill period). */
  readonly window: number;
  /** Algorithm (default `'fixed-window'`). */
  readonly algorithm?: Algorithm;
  /** Backend store (default an in-process {@link memoryStore}). */
  readonly store?: RateLimitStore;
  /** Key prefix/namespace (default `'rl:'`). */
  readonly prefix?: string;
  /**
   * Count requests that are themselves rejected (over-limit) against the limit.
   * Default `false` — see {@link RateLimitRule.countRejected}.
   */
  readonly countRejected?: boolean;
}

/** Response customization shared by {@link rateLimitResponse} and {@link rateLimit}. */
export interface RateLimitResponseOptions {
  /** Over-limit status code (default `429`). */
  readonly status?: number;
  /** Over-limit body — a string, a JSON value, or a function of the limiter info. */
  readonly message?: string | Json | ((info: RateLimitInfo) => string | Json);
  /**
   * Response headers. `true` (default) emits draft `RateLimit-Limit`/`-Remaining`/
   * `-Reset` — plus `Retry-After` **only when the request was rejected**; `false`
   * emits none; a function returns your own map.
   */
  readonly headers?: boolean | ((info: RateLimitInfo) => Record<string, string>);
}

/**
 * Options for the {@link rateLimit} **def** — frontend-safe only.
 *
 * @typeParam R - middleware this one depends on (their context is typed in the
 *   server-side `key`/`skip`).
 */
export interface RateLimitDefOptions<R extends readonly AnyMiddleware[]> {
  /** Middleware this one depends on — their context is available (and typed) in `key`/`skip`. */
  readonly requires?: R;
  /** Middleware name for docs/debugging (default `'rateLimit'`). */
  readonly name?: string;
}

/** One hit against a {@link Limiter}. */
export interface RateHit {
  /** When the hit happens (ms; default `Date.now()`). */
  readonly now?: number;
  /**
   * The hit's weight in the limit's units (default {@link DEFAULT_COST}, one request). Weight hits to make a limit
   * count tokens, bytes or money instead of calls; for money, use whole small units (e.g. micro-dollars) so totals
   * stay exact. `0` reports the current state without recording anything. A cost above the limit is never allowed.
   */
  readonly cost?: number;
}

/** The cost of a hit: `cost` or {@link DEFAULT_COST}. Throws a `RangeError` for a negative or non-finite cost. */
export function hitCost(cost: number | undefined): number {
  const c = cost ?? DEFAULT_COST;
  if (!Number.isFinite(c) || c < 0) {throw new RangeError(`rate-limit cost must be a finite number >= 0, got ${c}`);}
  return c;
}

/** A reusable rate limiter bound to a rule + store — usable anywhere, not just middleware. */
export interface Limiter {
  /** Record a hit for `key` (see {@link RateHit}: when, and how much it costs) and return the decision. */
  check(key: string, hit?: RateHit): MaybePromise<RateLimitResult>;
  /** Clear all state for `key`. */
  reset(key: string): MaybePromise<void>;
  /** The rule this limiter enforces. */
  readonly rule: RateLimitRule;
}

/**
 * Create a standalone {@link Limiter} — the rate-limit primitive the
 * {@link rateLimit} middleware is built on. Use it anywhere you have a key: a
 * plain handler, a queue/cron worker, a CLI, a different framework.
 *
 * ```ts
 * const lim = limiter({ limit: 100, window: 60_000, algorithm: 'token-bucket' })
 * const { allowed, retryAfter } = await lim.check(userId)
 * if (!allowed) throw reject(429, 'RATE_LIMITED', `retry in ${retryAfter}ms`)
 *
 * // a budget: 5 dollars a day, counted in micro-dollars
 * const spend = limiter({ limit: 5_000_000, window: 86_400_000 })
 * const { allowed: affordable } = await spend.check(userId, { cost: 12_500 })
 * ```
 */
export function limiter(opts: LimiterOptions): Limiter {
  const store = opts.store ?? memoryStore();
  const rule: RateLimitRule = {
    limit: opts.limit,
    window: opts.window,
    algorithm: opts.algorithm ?? DEFAULT_ALGORITHM,
    countRejected: opts.countRejected ?? false,
  };
  const prefix = opts.prefix ?? DEFAULT_PREFIX;
  return {
    rule,
    check: (key, hit) => store.consume(prefix + key, rule, hit?.now ?? Date.now(), hitCost(hit?.cost)),
    reset: (key) => Promise.resolve(store.reset?.(prefix + key)),
  };
}

/**
 * Compute the rate-limit response headers for `info`. `true` (default) emits the
 * draft `RateLimit-Limit`/`-Remaining`/`-Reset` headers — plus `Retry-After` **only
 * when the request was rejected** (`retryAfter > 0`); `false` emits none; a function
 * returns your own map (which **replaces** the defaults).
 *
 * Shared by {@link rateLimitResponse} (the 429) and the middleware's `alwaysHeaders`
 * option (informational headers on allowed responses).
 */
export function rateLimitHeaders(
  info: RateLimitInfo,
  headers: boolean | ((info: RateLimitInfo) => Record<string, string>) = true,
): Record<string, string> {
  if (headers === false) {return {};}
  if (typeof headers === 'function') {return { ...headers(info) };}
  const out: Record<string, string> = {
    'ratelimit-limit': String(info.limit),
    'ratelimit-remaining': String(info.remaining),
    'ratelimit-reset': String(Math.ceil(info.reset / MS_PER_SECOND)),
  };
  if (info.retryAfter > 0) {out['retry-after'] = String(Math.ceil(info.retryAfter / MS_PER_SECOND));}
  return out;
}

/**
 * Build a rate-limit (429) `Response` from limiter info — usable on its own,
 * outside any middleware (e.g. from a handler that called {@link limiter} directly).
 */
export function rateLimitResponse(info: RateLimitInfo, opts: RateLimitResponseOptions = {}): Response {
  const status = opts.status ?? DEFAULT_STATUS;
  const headers: Record<string, string> = rateLimitHeaders(info, opts.headers);
  const body = typeof opts.message === 'function' ? opts.message(info) : (opts.message ?? 'Too many requests');
  if (typeof body === 'string') {
    if (!('content-type' in headers)) {headers['content-type'] = 'text/plain; charset=utf-8';}
    return new Response(body, { status, headers });
  }
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * Create a rate-limiting middleware **def**. The def declares what the middleware
 * contributes (`{ ratelimit: RateLimitInfo }`) and its dependencies — but **no**
 * policy. Bind the key/limit/window/store with
 * [`rateLimit.server(def, { key, limit, window })`](./server).
 *
 * @typeParam R - inferred from `requires`; their context types flow into the
 *   server-side `key`/`skip`/`message`.
 */
export function rateLimit<const R extends readonly AnyMiddleware[] = readonly []>(opts?: RateLimitDefOptions<R>): RateLimitDef<R> {
  const name = opts?.name ?? 'rateLimit';
  return middleware(name, { provides: ctx<{ ratelimit: RateLimitInfo }>(), requires: (opts?.requires ?? []) as R });
}

/** The def type a {@link rateLimit} call produces — what `rateLimit.server` binds against. */
export type RateLimitDef<R extends readonly AnyMiddleware[] = readonly []> = MiddlewareDef<{ ratelimit: RateLimitInfo }, R>;

/* ============================================================================
 * Rate-limited doer — gates task starts through a {@link limiter}.
 * ==========================================================================*/

/** Minimum re-check delay when a deferred task has no explicit retry hint (ms). */
const DOER_RETRY_FLOOR = 50;

/** Details of a sustained backlog, passed to {@link RateLimitedDoerOptions.onBacklog}. */
export interface RateLimitedBacklogInfo {
  /** Tasks waiting on the rate limit to admit them (the queue depth). */
  readonly pending: number;
  /** How long the queue has been *continuously* non-empty (ms). */
  readonly nonEmptyForMs: number;
}

/**
 * Per-task options for a {@link rateLimitedDoer} — {@link DoerTaskOptions} (`group`/`priority`/
 * `createdAt`) plus a per-request **group limit** override. When a `group` and a group limit are
 * present, the task must clear both the global limit **and** its group's limit to be admitted.
 */
export interface RateTaskOptions extends DoerTaskOptions {
  /** Per-task group rate limit (a second gate, bucketed by `group`). Overrides {@link RateLimitedDoerOptions.groupLimit}. */
  readonly groupLimit?: number;
  /** Window for the group limit (ms; default: the global `window`). */
  readonly groupWindow?: number;
  /** Algorithm for the group limit (default: the global `algorithm`). */
  readonly groupAlgorithm?: Algorithm;
  /**
   * The task's weight against both the global and the group limit (default {@link DEFAULT_COST}). A task waits
   * until both limits have room for its whole cost; see {@link RateHit.cost}.
   */
  readonly cost?: number;
}

/** A {@link Doer} whose `do` accepts {@link RateTaskOptions} — i.e. a per-task group limit. */
export interface RateLimitedDoer extends Doer {
  /** Accept a task; `opts` may carry a per-task `group` + `groupLimit` (a second, per-group gate). */
  do(task: () => Promise<void>, opts?: RateTaskOptions): void;
}

/** Options for {@link rateLimitedDoer} — a {@link LimiterOptions} plus doer-specific knobs. */
export interface RateLimitedDoerOptions extends LimiterOptions {
  /** Limit key for the **global** bucket — a single shared bucket by default (`'doer'`), or derived per task. */
  readonly key?: string | ((opts: DoerTaskOptions) => string);
  /**
   * Default **group** limit — a second gate bucketed by a task's `group`, on top of the global limit.
   * A per-task {@link RateTaskOptions.groupLimit} overrides it. Omit for no group gate (global only).
   * The group window/algorithm default to the global ones unless overridden per task.
   */
  readonly groupLimit?: number;
  /** Derive a task's group bucket key (default: `opts.group`). Return `undefined` to skip the group gate for a task. */
  readonly groupKey?: (opts: DoerTaskOptions) => string | undefined;
  /**
   * Store for the group buckets (default: the global `store`). A distributed store limits groups
   * across a fleet. Groups need not be known up front — bucket state is per-group and **auto-evicted
   * when idle** (the {@link memoryStore} sweeps expired/idle keys; `@ayepi/rate/redis` sets TTLs), so
   * an unbounded, dynamic group space (per-user/per-model) won't grow without bound. For high churn,
   * pass a tuned store, e.g. `groupStore: memoryStore({ sweepEvery: 200, idleMs: 30_000 })`.
   */
  readonly groupStore?: RateLimitStore;
  /**
   * Which waiting task is admitted next: `'oldest'` (default) by `createdAt`, or `'priority'` — the highest
   * {@link DoerTaskOptions.priority} first, then the oldest. With `'priority'` an urgent task never waits behind a
   * backlog of less urgent ones held by the rate limit. Either way a task whose group is at its limit is skipped.
   */
  readonly order?: RateDoerOrder;
  /** Floor on the re-check delay for deferred tasks (ms, default 50). */
  readonly retryFloor?: number;
  /** Clock injection (default `Date.now`). */
  readonly now?: () => number;
  /** The doer that actually runs admitted tasks (default {@link unlimitedDoer}). Compose policies. */
  readonly doer?: Doer;
  /**
   * Notified when the pending queue stays **continuously non-empty** past
   * {@link RateLimitedDoerOptions.backlogAfterMs} — a sustained backlog of tasks the rate limit can't
   * admit fast enough. Purely observational (for alerting/autoscaling); it must not throw — if it
   * does, the throw is ignored. Requires `backlogAfterMs`.
   */
  readonly onBacklog?: (info: RateLimitedBacklogInfo) => void;
  /** How long the queue must stay non-empty before {@link RateLimitedDoerOptions.onBacklog} first fires (ms). */
  readonly backlogAfterMs?: number;
  /** Re-fire `onBacklog` every this many ms while still backed up. Omit to fire once per backlog episode. */
  readonly backlogEveryMs?: number;
  /**
   * Observe a store error during admission (e.g. a distributed store hiccup). The drain loop
   * never crashes on it — the task stays pending and admission is retried shortly. Off by
   * default; it must not throw — if it does, the throw is ignored.
   */
  readonly onError?: (err: unknown) => void;
}

/** How {@link rateLimitedDoer} picks the next waiting task to admit; see {@link RateLimitedDoerOptions.order}. */
export type RateDoerOrder = 'oldest' | 'priority';

interface DoerPending {
  readonly run: () => Promise<void>;
  readonly opts?: RateTaskOptions;
  readonly priority: number;
  readonly createdAt: number;
  readonly seq: number;
}

/** Whether `a` is admitted before `b` under `order`; equal ties keep insertion order (the earlier `seq`). */
const admitsBefore: Readonly<Record<RateDoerOrder, (a: DoerPending, b: DoerPending) => boolean>> = {
  oldest: (a, b) => a.createdAt < b.createdAt,
  priority: (a, b) => (a.priority !== b.priority ? a.priority > b.priority : a.createdAt < b.createdAt),
};

/**
 * A {@link Doer} (see `@ayepi/core/doer`) that caps the **start rate** of tasks using a
 * standalone {@link limiter} — the same primitive (and pluggable {@link RateLimitStore}/
 * algorithm) the {@link rateLimit} middleware uses. When the limiter admits a task it is
 * handed to an **inner doer** (default {@link unlimitedDoer}), so you can compose a rate
 * cap with a concurrency/ordering policy (e.g. `rateLimitedDoer({ …, doer: priorityDoer({ max: 4 }) })`).
 * Excess tasks wait and are admitted oldest-first, or most urgent first with `order: 'priority'`; a
 * distributed store rate-limits **across a fleet**.
 *
 * ```ts
 * import { rateLimitedDoer } from '@ayepi/rate'
 * import { createWork } from '@ayepi/work'
 *
 * const doer = rateLimitedDoer({ limit: 100, window: 60_000, algorithm: 'token-bucket' })
 * const w = createWork({ work: [sendEmail] as const, doer })
 * ```
 *
 * **Two-tier limiting.** Set a `groupLimit` (default, or per task via {@link RateTaskOptions}) and a
 * task must clear both the global limit **and** its `group`'s limit — e.g. a global API cap plus a
 * per-user / per-model cap. The group gate is checked first (a denied group check consumes nothing),
 * so a task whose group is at its limit is **skipped** rather than blocking other groups, and the
 * shared global bucket isn't spent on it. `group`/`groupLimit` are read at admission time.
 */
export function rateLimitedDoer(opts: RateLimitedDoerOptions): RateLimitedDoer {
  const store = opts.store ?? memoryStore();
  const lim = limiter({ ...opts, store }); // global gate — shares `store` so groups can reuse it
  const inner = opts.doer ?? unlimitedDoer();
  const now = opts.now ?? Date.now;
  const floor = opts.retryFloor ?? DOER_RETRY_FLOOR;
  const before = admitsBefore[opts.order ?? 'oldest'];
  const keyOf = (o: DoerTaskOptions | undefined): string => (typeof opts.key === 'function' ? opts.key(o ?? {}) : (opts.key ?? 'doer'));

  /* ---- group gate (optional): a second per-`group` limit on top of the global one ---- */
  const groupStore = opts.groupStore ?? store;
  const groupPrefix = (opts.prefix ?? DEFAULT_PREFIX) + 'grp:'; // namespaced apart from global keys
  const groupKeyOf = (o: RateTaskOptions | undefined): string | undefined => (opts.groupKey ? opts.groupKey(o ?? {}) : o?.group);
  const groupRuleFor = (o: RateTaskOptions | undefined): RateLimitRule | undefined => {
    const limit = o?.groupLimit ?? opts.groupLimit;
    if (limit === undefined) {return undefined;} // no group limit → global gate only
    return {
      limit,
      window: o?.groupWindow ?? opts.window,
      algorithm: o?.groupAlgorithm ?? opts.algorithm ?? DEFAULT_ALGORITHM,
      countRejected: false, // a denied group check must NOT consume — the skip depends on it
    };
  };
  const report = (err: unknown): void => {
    try {
      opts.onError?.(err);
    } catch {
      /* error reporting must never crash the drain loop */
    }
  };

  const pending: DoerPending[] = [];
  const idle: (() => void)[] = [];
  let seq = 0;
  let draining = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  /* ---- sustained-backlog watch (optional): fire while tasks stay queued on the rate limit ---- */
  const backlogWatch = opts.onBacklog !== undefined && opts.backlogAfterMs !== undefined;
  let nonEmptySince: number | null = null;
  let backlogTimer: ReturnType<typeof setTimeout> | null = null;
  const armBacklog = (ms: number): void => {
    backlogTimer = setTimeout(fireBacklog, ms)
    ;(backlogTimer as { unref?: () => void }).unref?.();
  };
  function fireBacklog(): void {
    try {
      opts.onBacklog!({ pending: pending.length, nonEmptyForMs: now() - nonEmptySince! });
    } catch {
      /* an observer must never disrupt the doer */
    }
    if (opts.backlogEveryMs !== undefined) {armBacklog(opts.backlogEveryMs);} // keep notifying while backed up
    else {backlogTimer = null;} // fire-once per episode
  }
  const syncBacklog = (): void => {
    if (!backlogWatch) {return;}
    if (pending.length > 0) {
      if (nonEmptySince === null) {
        nonEmptySince = now();
        armBacklog(opts.backlogAfterMs!);
      }
    } else {
      // queue drained — `do()` always calls this with a task queued, so an empty queue means
      // the backlog cleared; reset (idempotent) and cancel any pending alarm.
      nonEmptySince = null;
      if (backlogTimer) {
        clearTimeout(backlogTimer);
        backlogTimer = null;
      }
    }
  };

  const arm = (ms: number): void => {
    if (timer) {return;}
    timer = setTimeout(() => {
      timer = null;
      void drain();
    }, Math.max(floor, ms))
    ;(timer as { unref?: () => void }).unref?.();
  };
  /**
   * The first pending task under `order` not skipped this round (a fresh scan, so tasks queued mid-drain are
   * seen). `pending` is in insertion (seq) order, so equal ties keep the earliest.
   */
  const nextPending = (skipped: ReadonlySet<DoerPending>): DoerPending | undefined => {
    let best: DoerPending | undefined;
    for (const t of pending) {
      if (skipped.has(t)) {continue;}
      if (!best || before(t, best)) {best = t;}
    }
    return best;
  };
  const drain = async (): Promise<void> => {
    if (draining) {return;}
    draining = true;
    try {
      // In `order`, but SKIP tasks whose group is at its limit so a hot group can't block others;
      // stop when the shared global bucket is exhausted (nothing more can be admitted this round).
      const skipped = new Set<DoerPending>();
      let soonest = Infinity;
      for (;;) {
        if (inner.available() <= 0) {
          soonest = Math.min(soonest, floor); // inner doer saturated — re-check soon
          break;
        }
        const task = nextPending(skipped);
        if (!task) {break;} // everything left is capped on its group (all skipped) — nothing to admit
        const o = task.opts;
        // group gate first — a denied check consumes nothing, so skipping wastes no global token
        const groupRule = groupRuleFor(o);
        const gk = groupKeyOf(o);
        if (groupRule && gk !== undefined) {
          let gr;
          try {
            gr = await groupStore.consume(groupPrefix + gk, groupRule, now(), hitCost(o?.cost));
          } catch (err) {
            report(err);
            soonest = Math.min(soonest, floor); // group-store hiccup — back off the whole round
            break;
          }
          if (!gr.allowed) {
            soonest = Math.min(soonest, gr.retryAfter); // this group is capped → try other groups
            skipped.add(task);
            continue;
          }
        }
        // global gate (shared) — if it's out, no further task can be admitted this round
        let res;
        try {
          res = await lim.check(keyOf(o), { now: now(), cost: o?.cost });
        } catch (err) {
          report(err);
          soonest = Math.min(soonest, floor);
          break;
        }
        if (!res.allowed) {
          soonest = Math.min(soonest, res.retryAfter);
          break;
        }
        pending.splice(pending.indexOf(task), 1);
        inner.do(task.run, task.opts); // both gates passed → hand off to the inner doer
      }
      if (pending.length === 0) {for (const r of idle.splice(0)) {r();}}
      else {arm(soonest);} // pending remains → re-check when the soonest gate would allow again (soonest is finite here)
      syncBacklog(); // pending shrank (admitted) or held (rate-limited) — update the backlog clock
    } finally {
      draining = false;
    }
  };

  return {
    available: () => Math.min(Math.max(0, lim.rule.limit - pending.length), inner.available()),
    do(task, o) {
      pending.push({ run: task, opts: o, priority: o?.priority ?? 0, createdAt: o?.createdAt ?? now(), seq: seq++ });
      syncBacklog(); // a new task queued — start the backlog clock if this is the first
      void drain();
    },
    done: () => (pending.length === 0 ? inner.done() : new Promise<void>((r) => idle.push(() => void inner.done().then(r)))),
  };
}

/* ============================================================================
 * The algorithms, over a cell port — the in-memory store runs them on Maps, a database store on rows.
 * ==========================================================================*/

/** A window's running total (`fixed-window`, and each bucket of `sliding-window`), and when the window ends (epoch ms). */
export interface RateCounter {
  readonly count: number;
  readonly reset: number;
}
/** A token bucket's level, as of `ts` (epoch ms). */
export interface RateBucket {
  readonly tokens: number;
  readonly ts: number;
}
/** A per-key table of cells an algorithm reads and writes back. A `Map` is one. */
export interface RateCells<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
}
/** The cells {@link applyHit} works on: window counters and token buckets. */
export interface RateState {
  readonly counters: RateCells<RateCounter>;
  readonly buckets: RateCells<RateBucket>;
}

/**
 * Run one hit of weight `cost` for `key` under `rule` at `now` against `state`: the single implementation of all three
 * algorithms, which {@link memoryStore} runs on Maps and a database-backed {@link RateLimitStore} can run on rows
 * (inside one transaction, so the read and the write-back are atomic). Every changed cell is written back with `set`.
 */
export function applyHit(state: RateState, key: string, rule: RateLimitRule, now: number, cost: number): RateLimitResult {
  switch (rule.algorithm) {
    case 'sliding-window':
      return slidingWindow(state.counters, key, rule, now, cost);
    case 'token-bucket':
      return tokenBucket(state.buckets, key, rule, now, cost);
    default:
      return fixedWindow(state.counters, key, rule, now, cost);
  }
}

function fixedWindow(counters: RateCells<RateCounter>, key: string, rule: RateLimitRule, now: number, cost: number): RateLimitResult {
  const found = counters.get(key);
  const e = !found || found.reset <= now ? { count: 0, reset: now + rule.window } : found;
  const allowed = e.count + cost <= rule.limit;
  const count = allowed || rule.countRejected ? e.count + cost : e.count; // by default a rejected hit doesn't consume budget
  counters.set(key, { count, reset: e.reset });
  const reset = e.reset - now;
  return { allowed, limit: rule.limit, remaining: Math.max(0, rule.limit - count), reset, retryAfter: allowed ? 0 : reset };
}

function slidingWindow(counters: RateCells<RateCounter>, key: string, rule: RateLimitRule, now: number, cost: number): RateLimitResult {
  const windowStart = Math.floor(now / rule.window) * rule.window;
  const curKey = `${key}|${windowStart}`;
  const prevKey = `${key}|${windowStart - rule.window}`;
  const found = counters.get(curKey);
  const cur = !found || found.reset <= now ? { count: 0, reset: windowStart + rule.window } : found;
  // prevKey already encodes the immediately-previous window, so its count always applies
  const prevCount = counters.get(prevKey)?.count ?? 0;
  const weight = (rule.window - (now - windowStart)) / rule.window;
  // would admitting this hit stay within the limit?
  const allowed = prevCount * weight + cur.count + cost <= rule.limit;
  const count = allowed || rule.countRejected ? cur.count + cost : cur.count; // by default a rejected hit doesn't carry into the next window
  counters.set(curKey, { count, reset: cur.reset });
  const weighted = prevCount * weight + count;
  const reset = windowStart + rule.window - now;
  return { allowed, limit: rule.limit, remaining: Math.max(0, Math.floor(rule.limit - weighted)), reset, retryAfter: allowed ? 0 : reset };
}

function tokenBucket(buckets: RateCells<RateBucket>, key: string, rule: RateLimitRule, now: number, cost: number): RateLimitResult {
  const cap = rule.limit;
  const refillPerMs = rule.limit / rule.window;
  const b = buckets.get(key) ?? { tokens: cap, ts: now };
  const level = Math.min(cap, b.tokens + (now - b.ts) * refillPerMs);
  const allowed = level >= cost; // a rejected request never has the tokens to charge, so `countRejected` is moot here
  const tokens = allowed ? level - cost : level;
  buckets.set(key, { tokens, ts: now });
  const remaining = Math.floor(tokens);
  const retryAfter = allowed ? 0 : Math.ceil((cost - tokens) / refillPerMs);
  const reset = Math.ceil((cap - tokens) / refillPerMs);
  return { allowed, limit: cap, remaining, reset, retryAfter };
}

/**
 * When a window counter can be dropped (epoch ms): one window after its own window ends, because the next
 * sliding window weighs it as its previous window.
 */
export function counterExpiry(counter: RateCounter, rule: RateLimitRule): number {
  return counter.reset + rule.window;
}

/**
 * When a token bucket can be dropped (epoch ms): once it has refilled to full (a missing bucket reads as full, so
 * dropping it then changes nothing), and no sooner than `idle` after its last hit.
 */
export function bucketExpiry(bucket: RateBucket, rule: RateLimitRule, idle: number): number {
  const refillPerMs = rule.limit / rule.window;
  return bucket.ts + Math.max(idle, Math.ceil(Math.max(0, rule.limit - bucket.tokens) / refillPerMs));
}

/** Options for {@link memoryStore}. */
export interface MemoryStoreOptions {
  /**
   * Sweep expired/idle entries once every this many `consume` calls (default 1000). Lower bounds
   * memory tighter when keys churn — e.g. many short-lived rate-limit **groups** (per-user/per-model)
   * that aren't known up front — at a little more periodic scan cost.
   */
  readonly sweepEvery?: number;
  /**
   * Keep an idle **token-bucket** key at least this long after its last hit (ms, default 10 min). A
   * bucket is never dropped before it has refilled to full, so dropping it never grants extra tokens.
   * Windowed (`fixed-window`/`sliding-window`) counters are dropped one window after their own window
   * ends (a sliding window weighs the previous one), regardless of this.
   */
  readonly idleMs?: number;
}

/**
 * An in-process {@link RateLimitStore} implementing all three algorithms. The default store — fine
 * for a single instance; use a distributed store (e.g. `@ayepi/rate/redis`, which sets key TTLs) to
 * share limits across pods.
 *
 * **Bounded memory for dynamic keys.** Entries are swept lazily so an unbounded, not-known-in-advance
 * key space (per-user/per-model rate-limit **groups**) doesn't grow without bound: a windowed counter
 * is dropped one window after its window ends, and an idle token-bucket once it has refilled to full
 * (and no sooner than {@link MemoryStoreOptions.idleMs}).
 * Active keys live long enough to enforce the limit; idle ones go away. Tune {@link MemoryStoreOptions}
 * for high churn.
 */
export function memoryStore(opts: MemoryStoreOptions = {}): RateLimitStore {
  const sweepEvery = opts.sweepEvery ?? SWEEP_EVERY;
  const idleMs = opts.idleMs ?? BUCKET_IDLE_MS;
  const counters = new Map<string, RateCounter>();
  const buckets = new Map<string, RateBucket>();
  /** When each cell may be dropped (epoch ms), set on every write: no algorithm reads it after that. */
  const expires = { counters: new Map<string, number>(), buckets: new Map<string, number>() };
  let ops = 0;
  const sweep = (now: number) => {
    if (++ops % sweepEvery !== 0) {return;}
    for (const [k, at] of expires.counters) {
      if (at <= now) {
        counters.delete(k);
        expires.counters.delete(k);
      }
    }
    for (const [k, at] of expires.buckets) {
      if (at <= now) {
        buckets.delete(k);
        expires.buckets.delete(k);
      }
    }
  };
  return {
    consume(key, rule, now, cost) {
      sweep(now);
      return applyHit({
        counters: {
          get: (k) => counters.get(k),
          set: (k, c) => {
            counters.set(k, c);
            expires.counters.set(k, counterExpiry(c, rule)); // a sliding window weighs its previous window's counter
          },
        },
        buckets: {
          get: (k) => buckets.get(k),
          set: (k, b) => {
            buckets.set(k, b);
            expires.buckets.set(k, bucketExpiry(b, rule, idleMs));
          },
        },
      }, key, rule, now, cost);
    },
    reset(key) {
      for (const k of counters.keys()) {
        if (k === key || k.startsWith(`${key}|`)) {
          counters.delete(k);
          expires.counters.delete(k);
        }
      }
      buckets.delete(key);
      expires.buckets.delete(key);
    },
  };
}

/* ---- escalation: strikes → bans that grow ---- */

/*
 * Jail — escalation for repeat offenders.
 *
 * A rate limit answers each request on its own: a client over the limit gets a 429, and the moment its window
 * resets it is back to full speed. A {@link jail} remembers who keeps going over. Each rejection is a **strike**;
 * `strikes` of them within `within` put the key in jail for a **ban** — every request is refused, before any store
 * is consulted, until the ban ends. A key banned again soon after is banned longer (`growth`×, up to `maxBan`); a
 * key that stays clean for `forget` after its ban starts over from the first ban length.
 *
 * ```ts
 * import { jail, limiter } from '@ayepi/rate'
 *
 * const lim = limiter({ limit: 100, window: 60_000 })
 * const j = jail({ strikes: 20, within: 60_000, ban: 60_000, growth: 4, maxBan: 3_600_000 })
 *
 * if (j.check(ip).banned) return tooMany()        // in jail: refused, nothing else runs
 * const r = await lim.check(ip)
 * if (!r.allowed) { j.strike(ip); return tooMany() }
 * ```
 *
 * The middleware takes one as `rateLimit.server(def, { jail })`, which does exactly that per request. State is kept
 * in memory, per process, bounded by `maxKeys` (the least recently seen key is forgotten first).
 */

/** Options for {@link jail}. Every field has a default. */
export interface JailOptions {
  /** Rejections within {@link within} that put a key in jail (default `10`). */
  readonly strikes?: number;
  /** The window strikes are counted in, ms (default `60_000`). */
  readonly within?: number;
  /** The first ban, ms (default `60_000`). */
  readonly ban?: number;
  /** Each further ban lasts this many times the one before (default `2`). */
  readonly growth?: number;
  /** The longest ban, ms (default 24 hours). */
  readonly maxBan?: number;
  /**
   * How long after its last ban ends a key's record is kept, ms (default 24 hours). A key banned again within it gets
   * a longer ban; after it, the next ban is the first length again.
   */
  readonly forget?: number;
  /** The most keys remembered; past it the least recently seen key is dropped (default `100_000`). */
  readonly maxKeys?: number;
  /** Clock, ms since the epoch (default `Date.now`). */
  readonly now?: () => number;
  /** Told when a key is put in jail (log it, alert). It must not throw; a throw is ignored. */
  readonly onBan?: (key: string, ban: JailBan) => void;
}

/** A ban just given, as {@link JailOptions.onBan} hears of it. */
export interface JailBan {
  /** When it ends, ms since the epoch. */
  readonly until: number;
  /** How long it lasts, ms. */
  readonly length: number;
  /** Which ban this is for the key (1 for the first, 2 for the next one within `forget`, …). */
  readonly count: number;
}

/** A key's standing. */
export interface JailStatus {
  /** In jail now. */
  readonly banned: boolean;
  /** Ms until the ban ends (0 when not banned). */
  readonly retryAfter: number;
  /** When the ban ends, ms since the epoch (0 when not banned). */
  readonly until: number;
  /** Bans the key has had within `forget` of each other, this one included. */
  readonly count: number;
  /** Strikes in the current window. */
  readonly strikes: number;
}

/** A jail: {@link jail}'s result. */
export interface Jail {
  /** The key's standing now. Records nothing. */
  check(key: string): JailStatus;
  /** Record one strike (a rejection) for the key; returns its standing after it, `banned` when this strike jailed it or it already was. */
  strike(key: string): JailStatus;
  /** Put the key in jail now, for its next ban length, whatever its strikes. */
  ban(key: string): JailStatus;
  /** Forget the key: lift its ban, clear its strikes and its record. */
  release(key: string): void;
  /** The keys in jail now, with when each ban ends. */
  banned(): Array<{ readonly key: string; readonly until: number; readonly count: number }>;
  /** Keys remembered (strikes, bans or records). */
  readonly size: number;
}

interface Cell {
  /** Strikes counted since `since`. */
  hits: number;
  since: number;
  /** End of the current or last ban (0: never banned). */
  until: number;
  /** Bans so far within `forget` of each other. */
  count: number;
}

const DAY = 24 * 60 * 60_000;

/** Check a numeric option: a finite number above `min`. */
function positive(name: string, v: number, min = 0): number {
  if (!Number.isFinite(v) || v <= min) { throw new RangeError(`jail: ${name} must be a number above ${min}, got ${v}`); }
  return v;
}

/** Create a {@link Jail}. Throws a `RangeError` for a non-positive option (or a `growth` below 1). */
export function jail(opts: JailOptions = {}): Jail {
  const strikes = positive('strikes', opts.strikes ?? 10);
  const within = positive('within', opts.within ?? 60_000);
  const first = positive('ban', opts.ban ?? 60_000);
  const growth = opts.growth ?? 2;
  if (!Number.isFinite(growth) || growth < 1) { throw new RangeError(`jail: growth must be a number of at least 1, got ${growth}`); }
  const maxBan = Math.max(first, positive('maxBan', opts.maxBan ?? DAY));
  const forget = positive('forget', opts.forget ?? DAY);
  const maxKeys = positive('maxKeys', opts.maxKeys ?? 100_000);
  const now = opts.now ?? Date.now;
  const cells = new Map<string, Cell>();

  /** The key's cell with stale parts reset (its strike window, a record past `forget`), moved to most recent. */
  const touch = (key: string, t: number, create: boolean): Cell | undefined => {
    let c = cells.get(key);
    if (c) {
      cells.delete(key);
      if (t - c.since >= within) { c.hits = 0; c.since = t; }
      if (c.count > 0 && c.until <= t && t - c.until >= forget) { c.count = 0; c.until = 0; }
      if (c.hits === 0 && c.count === 0 && !create) { return undefined; } // nothing left worth keeping
    } else {
      if (!create) { return undefined; }
      c = { hits: 0, since: t, until: 0, count: 0 };
    }
    cells.set(key, c);
    while (cells.size > maxKeys) { cells.delete(cells.keys().next().value as string); }
    return c;
  };

  const status = (c: Cell | undefined, t: number): JailStatus => {
    if (!c) { return { banned: false, retryAfter: 0, until: 0, count: 0, strikes: 0 }; }
    const banned = c.until > t;
    return { banned, retryAfter: banned ? c.until - t : 0, until: banned ? c.until : 0, count: c.count, strikes: c.hits };
  };

  const sentence = (key: string, c: Cell, t: number): void => {
    c.count += 1;
    const length = Math.min(maxBan, first * growth ** (c.count - 1));
    c.until = t + length;
    c.hits = 0;
    c.since = t;
    try { opts.onBan?.(key, { until: c.until, length, count: c.count }); } catch { /* reporting never breaks limiting */ }
  };

  return {
    check(key) {
      const t = now();
      return status(touch(key, t, false), t);
    },
    strike(key) {
      const t = now();
      const c = touch(key, t, true)!;
      if (c.until > t) { return status(c, t); } // already in jail: strikes while banned don't lengthen it
      c.hits += 1;
      if (c.hits >= strikes) { sentence(key, c, t); }
      return status(c, t);
    },
    ban(key) {
      const t = now();
      const c = touch(key, t, true)!;
      sentence(key, c, t);
      return status(c, t);
    },
    release(key) { cells.delete(key); },
    banned() {
      const t = now();
      const out: Array<{ key: string; until: number; count: number }> = [];
      for (const [key, c] of cells) { if (c.until > t) { out.push({ key, until: c.until, count: c.count }); } }
      return out;
    },
    get size() { return cells.size; },
  };
}
