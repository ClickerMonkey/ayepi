/**
 * # Engine
 *
 * `createWork` ties the ports together into a running {@link WorkSystem}: a typed
 * registry, a **doer**-driven worker loop (the doer decides how many items to pull and
 * which to run next), per-item heartbeats, retry by **re-enqueue**, group linking +
 * result resolution, batching, distributed wait handles, a built-in non-blocking
 * dependency type, and scheduling. A `skipQueue` work runs in-process (doer + retries,
 * no queue/store/heartbeat). Distributed coordination uses the store's
 * `setIfNotExists`/`increment` atoms and pub/sub fanout, so the same logic runs on one
 * process or a fleet.
 *
 * @module
 */

import { unlimitedDoer, type Doer } from '@ayepi/core/doer';
import { backoff, getDefaultRetryOptions, retry, RetryAbort, type RetryOptions } from '@ayepi/core/retry';
import { defaultCodec, type JsonCodec } from './json';
import { memoryBackend } from './memory';
import type { Backend, PulledWork, PushOptions, Queue, QueueHold, QueueRemoveFilter, RemovedItem } from './ports';
import { assertRemoveFilter, mergeTags } from './tags';
import { Napper, genId, identityLogWith, merge, sleep } from './internal';
import { WorkCancelledError, WorkDelayError } from './errors';
import { DEPENDENCY_TYPE, dependencyHandler, dependency } from './dependency';
import { startSchedule } from './schedule';
import { createWorkStats } from './stats';
import { defineWork } from './types';
import type { StatValue } from '@ayepi/core/stats';
import type {
  CancelledWork,
  CancelQueuedOptions,
  ActiveWork,
  AnyWorkBuilder,
  DependencyCondition,
  FailureDecision,
  ScheduleConfig,
  Work,
  WorkContext,
  WorkEvent,
  WorkHandle,
  WorkInstanceOptions,
  WorkState,
  WorkSystem,
  WorkSystemOptions,
} from './types';

/* ---- tunable constants ---- */
/** Default idle poll interval (ms). */
const DEFAULT_POLL_INTERVAL = 1000;
/** Default lease/visibility timeout for a pulled item (ms). */
const DEFAULT_VISIBILITY = 30_000;
/** Heartbeat interval = visibility / this, so a lease is refreshed well before it lapses. */
const HEARTBEAT_DIVISOR = 3;
/** Default key namespace. */
const DEFAULT_PREFIX = 'work:';
/** Hard cap on how many items one poll fetches, regardless of doer appetite. */
const POLL_BATCH_CAP = 512;
/** TTL for results / states / group bookkeeping (ms). */
const RESULT_TTL = 86_400_000;
/** TTL for the "someone is waiting" registry key (ms). */
const WAIT_TTL = 3_600_000;
/** How often a distributed waiter re-polls the store alongside pub/sub (ms). */
const WAIT_POLL = 250;
/** Grace before the orphan check, so an in-process awaiter can register first (ms). */
const UNHANDLED_GRACE = 100;
/** Re-delivery delay for a work type this instance doesn't know (ms). */
const UNKNOWN_TYPE_DELAY = 5000;
/** A popped item this far (ms) before its `startAt` is put back rather than run (handles backends that can't honor a long delay). */
const SCHED_TOLERANCE = 1000;
/** Scheduler tick interval (ms). */
const SCHED_TICK = 1000;
/** TTL for a schedule's per-fire lease (ms). */
const SCHED_LEASE_TTL = 90_000;
/** Max time `stop()` waits for in-flight work to drain (ms). */
const STOP_DRAIN = 5000;
/** A dependency dead-letters on timeout rather than retrying. */
const DEP_RETRY_ATTEMPTS = 1;
/** Items {@link WorkSystem.cancelQueued} removes from a queue at a time. */
const CANCEL_BATCH = 500;
/** Default max messages redriven from the DLQ per idle poll. */
const REDRIVE_DEFAULT = 10;

/** The internal queue envelope (the JSON body on the wire). `input` is codec-encoded; options are inlined. */
interface Envelope {
  readonly id: string;
  readonly type: string;
  readonly groupId: string;
  readonly input: string;
  readonly queueAt: number;
  readonly startAt: number;
  readonly attempt: number;
  readonly priority: number;
  readonly group?: string;
  /** Queue-time tags, passed on to everything this item queues (the type's and system's tags are added at each push). */
  readonly tags?: readonly string[];
  readonly retry: RetryOptions;
  /** Absolute deadline (epoch ms); past it the item expires instead of retrying. */
  readonly deadline?: number;
  /** The id of the work that queued this one (undefined at the top level). */
  readonly parent?: string;
  /** When queued by a fired dependency, the ids this work depended on. */
  readonly dependents?: readonly string[];
  /**
   * Which delivery of this life the envelope is: absent on the first one, then 1, 2, … for each
   * re-push (a retry or a reschedule) from a leased delivery. See `handoff` in {@link createWork}.
   */
  readonly seq?: number;
  /** A random token naming this re-pushed delivery (with `seq`), recorded as the live delivery once committed. */
  readonly token?: string;
}

/** What identifies one item's life and describes it in its state and events (a subset of the {@link Envelope}). */
type ItemInfo = Pick<Envelope, 'id' | 'type' | 'groupId' | 'attempt' | 'queueAt' | 'startAt' | 'priority' | 'group' | 'parent' | 'dependents'>;

/** The single terminal outcome an item's life ends with. */
type Outcome = 'success' | 'dead' | 'cancelled';

/** A cancel request: present (with its optional reason) once `cancel` was called for an item. */
interface CancelRequest {
  readonly reason?: string;
}

/** Statuses an item never leaves. */
const TERMINAL_STATUS: ReadonlySet<WorkState['status']> = new Set(['success', 'failed', 'dead', 'cancelled']);

/** Resolved per-instance options. */
interface Resolved {
  readonly delay: number;
  /** Absolute start time (epoch ms) when `runAt`/`delay` was given; else undefined → `queueAt + delay`. */
  readonly runAt?: number;
  readonly retry: RetryOptions;
  readonly priority: number;
  readonly group?: string;
  /** Queue-time and computed tags (inherited by what the item queues). */
  readonly tags?: readonly string[];
  /** Absolute deadline (epoch ms), from `deadline`/`timeout`. */
  readonly deadline?: number;
  readonly skipQueue: boolean;
}

const unref = (t: { unref?: () => void }): void => void t.unref?.();
const errString = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
/** Brand stamped on a runtime `WorkResult` node — distinguishes a handler instruction from a raw value. */
const WR_BRAND: unique symbol = Symbol.for('ayepi.work.result');

/**
 * Create a work system. Zero-config (`createWork()`) uses the bundled in-memory backend
 * and an {@link unlimitedDoer}; pass `work: [...] as const` for a typed registry, a
 * `doer` to govern concurrency, and/or `queue`/`pubsub`/`store` to go distributed.
 */
export function createWork<const Defs extends readonly AnyWorkBuilder[]>(opts: WorkSystemOptions & { work?: Defs } = {}): WorkSystem<Defs> {
  const mem = opts.queue && opts.pubsub && opts.store ? null : memoryBackend({ now: opts.now });
  const backend: Backend = {
    queue: opts.queue ?? mem!.queue,
    pubsub: opts.pubsub ?? mem!.pubsub,
    store: opts.store ?? mem!.store,
  };
  const { pubsub, store } = backend;

  const globalCodec: JsonCodec = opts.codec ?? defaultCodec;
  const globalDoer: Doer = opts.doer ?? unlimitedDoer();
  const pollInterval = opts.pollInterval ?? DEFAULT_POLL_INTERVAL;
  const visibility = opts.visibility ?? DEFAULT_VISIBILITY;
  const heartbeatEvery = opts.heartbeat ?? Math.floor(visibility / HEARTBEAT_DIVISOR);
  const prefix = opts.prefix ?? DEFAULT_PREFIX;
  const logWith = opts.logWith ?? identityLogWith;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const newId = opts.generateId ?? genId; // engine-minted ids (groups, name-form, dependency keys)
  const strictReturnDefault = opts.strictReturn ?? true;
  const attemptsOf = (r: RetryOptions): number => r.attempts ?? getDefaultRetryOptions().attempts ?? 1;

  const stats = createWorkStats(opts.metrics);

  const k = (suffix: string): string => prefix + suffix;
  /** Report a swallowed non-critical error (best-effort — a throwing `onError` is itself ignored). */
  const report = (err: unknown, phase: 'commit' | 'queue' | 'schedule'): void => {
    try {
      opts.onError?.(err, phase);
    } catch {
      /* error reporting must never disrupt the engine */
    }
  };
  /**
   * Run a load-bearing backend call (store/queue write) with optional {@link WorkSystemOptions.portRetry}
   * resilience — a transient blip is absorbed before the error reaches the engine's commit/queue handling.
   * (The bundled Redis/SQS backends also retry per call; this is an engine-level safety net for any backend.)
   */
  const port = <T>(fn: () => Promise<T>): Promise<T> => (opts.portRetry ? retry<T>(fn, { ...opts.portRetry }) : fn());
  /**
   * The lifecycle combinator: run `fn`, then **always** run `release` (the teardown for state
   * acquired *before* the call — an active-set entry, a heartbeat, …). The `finally` guarantees the
   * release on every path (success, throw, early return), so no failure can leak that state. Pair it
   * with an acquire that returns its own `release` (e.g. {@link claim}) so start↔stop can't drift apart.
   */
  const scoped = async <R>(release: () => void, fn: () => Promise<R>): Promise<R> => {
    try {
      return await fn();
    } finally {
      release();
    }
  };
  /** Publish a best-effort notification; never throws synchronously (so callers can fire-and-forget it). */
  const publish = (obj: unknown): Promise<void> => {
    try {
      return Promise.resolve(pubsub.publish(JSON.stringify(obj))).then(() => undefined);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };
  /** Fire a best-effort pub/sub notification detached — waiters also reach it via the store poll. */
  const notify = (obj: unknown): void => void publish(obj).catch((err) => report(err, 'commit'));
  const emit = (event: WorkEvent): void => {
    try {
      opts.onEvent?.(event);
    } catch {
      /* a throwing global handler never disrupts the engine */
    }
    const type = (event as { type?: string }).type;
    if (type !== undefined) {
      try {
        registry.get(type)?.def.options.onEvent?.(event);
      } catch {
        /* a throwing per-type handler never disrupts the engine */
      }
    }
  };

  /* ---- registry ---- */
  const registry = new Map<string, AnyWorkBuilder>();
  for (const builder of opts.work ?? []) {registry.set(builder.type, builder);}
  const codecFor = (type: string): JsonCodec => registry.get(type)?.def.options.codec ?? globalCodec;
  const doerFor = (type: string): Doer => registry.get(type)?.def.options.doer ?? globalDoer;
  /** The queue a type's items live on (its own, or the system default). New pushes for `type` go here. */
  const queueFor = (type: string): Queue => registry.get(type)?.def.options.queue ?? backend.queue;
  /** Every distinct queue the registry uses (the default + any per-type queues) — polled fairly by the loop. */
  const distinctQueues = (): Queue[] => {
    const set = new Set<Queue>([backend.queue]);
    for (const b of registry.values()) {
      if (b.def.options.queue) {set.add(b.def.options.queue);}
    }
    return [...set];
  };

  /** Resolve an item's effective options: queue-time > type `options(input)` > type constants > defaults. */
  const resolveOptions = (type: string, input: unknown, qOpts?: WorkInstanceOptions): Resolved => {
    const tOpts = registry.get(type)?.def.options;
    const computed = tOpts?.options?.(input as never) ?? {};
    const timeout = qOpts?.timeout ?? computed.timeout ?? tOpts?.timeout;
    const tags = mergeTags(computed.tags, qOpts?.tags);
    return {
      tags: tags.length ? tags : undefined,
      delay: qOpts?.delay ?? computed.delay ?? 0,
      runAt: qOpts?.runAt ?? computed.runAt, // absolute schedule wins over delay (resolved into startAt at submit)
      priority: qOpts?.priority ?? computed.priority ?? tOpts?.priority ?? 0,
      group: qOpts?.group ?? computed.group ?? tOpts?.group,
      // absolute deadline: explicit wins over a relative timeout (resolved against now ≈ queueAt)
      deadline: qOpts?.deadline ?? computed.deadline ?? (timeout !== undefined ? now() + timeout : undefined),
      // global retry defaults (incl. setDefaultRetryOptions) < system < type < computed < queue-time
      retry: { ...getDefaultRetryOptions(), ...opts.retry, ...tOpts?.retry, ...computed.retry, ...qOpts?.retry },
      skipQueue: qOpts?.skipQueue ?? computed.skipQueue ?? tOpts?.skipQueue ?? false,
    };
  };

  /* ---- state tracking ---- */
  const allStates = new Map<string, WorkState>();
  const groupIndex = new Map<string, Map<string, WorkState>>();
  const recordState = (state: WorkState, groupId: string): void => {
    allStates.set(state.id, state);
    let g = groupIndex.get(groupId);
    if (!g) {
      g = new Map();
      groupIndex.set(groupId, g);
    }
    g.set(state.id, state);
  };
  const setState = async (partial: Omit<WorkState, 'groupId'>, groupId: string): Promise<void> => {
    const state: WorkState = { ...partial, groupId };
    const { result: _result, ...forStore } = state; // result lives under its own key; keep stored state JSON-safe
    await port(() => Promise.resolve(store.set(k(`state:${state.id}`), JSON.stringify(forStore), RESULT_TTL)));
    recordState(state, groupId);
  };

  /**
   * Claim the single terminal outcome of an item's life. Every terminal path (success, dead-letter, expiry, cancel)
   * goes through it, so an item settles its group exactly once even when a cancel races a finishing run or a
   * redelivered item runs twice. A DLQ redrive starts a new life (a fresh `queueAt`).
   */
  const endKey = (info: ItemInfo): string => k(`end:${info.id}:${info.queueAt}`);
  const endOnce = (info: ItemInfo, outcome: Outcome): Promise<boolean> => port(() => Promise.resolve(store.setIfNotExists(endKey(info), outcome, RESULT_TTL)));
  const readState = async (id: string): Promise<WorkState | undefined> => {
    const s = await Promise.resolve(store.get(k(`state:${id}`)));
    if (s === undefined) {return allStates.get(id);} // fall back to local (skip-queue) state
    try {
      return JSON.parse(s) as WorkState;
    } catch {
      return undefined;
    }
  };

  /** Atomic add via the store `increment` atom, falling back to a (single-process-safe) get+set. */
  const storeIncrement = (key: string, by: number, ttl: number): Promise<number> =>
    port(async () => {
      if (store.increment) {return await Promise.resolve(store.increment(key, by, ttl));}
      const cur = Number((await Promise.resolve(store.get(key))) ?? '0') + by; // non-atomic fallback (single-process only)
      await Promise.resolve(store.set(key, String(cur), ttl));
      return cur;
    });
  const groupIncr = (groupId: string, by: number): Promise<number> => storeIncrement(k(`group:${groupId}:open`), by, RESULT_TTL);
  /** Roll back a group hold (`groupIncr(+1)`) whose item never reached the queue / a terminal path — best-effort, so the group can still settle. */
  const undoHold = (groupId: string): Promise<void> => groupIncr(groupId, -1).then(() => undefined).catch((err) => report(err, 'commit'));
  const settleGroup = async (groupId: string): Promise<void> => {
    const open = await groupIncr(groupId, -1);
    if (open > 0) {return;}
    await port(() => Promise.resolve(store.set(k(`group:${groupId}:done`), '1', RESULT_TTL)));
    notify({ kind: 'group-done', groupId }); // best-effort wake; waiters also poll the store
    const r = await Promise.resolve(store.get(k(`group:${groupId}:result`)));
    emit({ kind: 'group-done', groupId, result: r === undefined ? undefined : globalCodec.parse(r), at: now() });
    maybeUnhandled(groupId);
  };

  /* ---- WorkResult instructions: lazy nodes built by a handler's ctx, applied after it returns ---- */
  type WRItem = Work | WRNode;
  type WRData =
    | { readonly kind: 'void' }
    | { readonly kind: 'result'; readonly value: unknown; readonly final: boolean; readonly append?: (existing: unknown) => unknown }
    | { readonly kind: 'queue'; readonly items: readonly WRItem[]; readonly options?: WorkInstanceOptions; readonly chains: WRChain[]; frontier: readonly WRItem[] };
  interface WRChain {
    readonly on: readonly WRItem[];
    readonly queue: readonly Work[];
    readonly condition: DependencyCondition;
    readonly options?: WorkInstanceOptions;
  }
  interface WRNode {
    readonly [WR_BRAND]: true;
    readonly data: WRData;
    next(next: Work | readonly Work[], condition?: DependencyCondition, options?: WorkInstanceOptions): WRNode;
  }
  const isWR = (x: unknown): x is WRNode => typeof x === 'object' && x !== null && (x as Record<symbol, unknown>)[WR_BRAND] === true;
  const toItems = (x: WRItem | readonly WRItem[]): WRItem[] => (Array.isArray(x) ? [...(x as readonly WRItem[])] : [x as WRItem]);
  const makeNode = (data: WRData): WRNode => {
    const node: WRNode = {
      [WR_BRAND]: true,
      data,
      next(nextItems, condition = 'all-success', options) {
        if (data.kind !== 'queue') {throw new Error('.next() is only valid on ctx.queue(...)');}
        const q = toItems(nextItems as WRItem | readonly WRItem[]) as Work[];
        data.chains.push({ on: data.frontier, queue: q, condition, options });
        data.frontier = q;
        return node; // mutate-and-return: one registered node per chain
      },
    };
    return node;
  };
  /** Collect the Work ids to wait on within items (recursing into nested `queue` nodes). */
  const workIdsOf = (items: readonly WRItem[]): string[] => items.flatMap((it) => (isWR(it) ? (it.data.kind === 'queue' ? workIdsOf(it.data.items) : []) : [it.id]));

  interface ExecMeta {
    readonly id: string;
    readonly groupId: string;
    readonly attempt: number;
    readonly parent?: string;
    readonly dependents?: readonly string[];
  }
  const makeContext = (meta: ExecMeta, created: Set<WRNode>, signal: AbortSignal): WorkContext => {
    const reg = (n: WRNode): WRNode => (created.add(n), n);
    const ctx = {
      id: meta.id,
      groupId: meta.groupId,
      attempt: meta.attempt,
      parent: meta.parent,
      dependents: meta.dependents,
      result: (value: unknown, options?: { final?: boolean; append?: (existing: unknown) => unknown }) => reg(makeNode({ kind: 'result', value, final: !!options?.final, append: options?.append })),
      queue: (items: WRItem | readonly WRItem[], options?: WorkInstanceOptions) => {
        const arr = toItems(items);
        return reg(makeNode({ kind: 'queue', items: arr, options, chains: [], frontier: arr }));
      },
      void: () => reg(makeNode({ kind: 'void' })),
      states: storeStates,
      claim: storeClaim,
      signal,
    };
    return ctx as unknown as WorkContext; // internal cast: loose node-builders behind the typed WorkContext
  };
  const storeStates = (ids: readonly string[]): Promise<(WorkState | undefined)[]> => Promise.all(ids.map(readState));
  const storeClaim = (key: string): Promise<boolean> => Promise.resolve(store.setIfNotExists(k(key), '1', RESULT_TTL));

  /* ---- queued enqueue plumbing ---- */
  /** Push an envelope onto **its type's** queue (default or per-type), invisible for `delay` ms. */
  const pushEnvelope = (env: Envelope, delay: number): Promise<void> => {
    const options = pushOptions(env, delay);
    return port(() => Promise.resolve(queueFor(env.type).push(JSON.stringify(env), options)).then(() => undefined));
  };
  /** What the queue is told about an envelope: its delay, priority and tags (type + system + inherited). */
  const pushOptions = (env: Envelope, delay: number): PushOptions => {
    const tags = mergeTags(registry.get(env.type)?.def.options.tags, opts.tags?.({ id: env.id, type: env.type, groupId: env.groupId, parent: env.parent }), env.tags);
    return { delay, ...(env.priority ? { priority: env.priority } : {}), ...(tags.length ? { tags } : {}) };
  };
  /** Resolve when a deferred/scheduled item should next run (absolute epoch ms). */
  const resolveRunAt = (when: { runAt?: number; delay?: number }): number => when.runAt ?? now() + (when.delay ?? 0);

  const submitQueued = (id: string, type: string, input: unknown, groupId: string, ro: Resolved, meta?: { parent?: string; dependents?: readonly string[] }): Promise<void> => {
    const queueAt = now();
    const startAt = ro.runAt ?? queueAt + ro.delay; // absolute schedule, else queueAt + delay
    return (async () => {
      await groupIncr(groupId, +1); // acquire a group hold (released when the item later settles)
      try {
        await setState({ id, type, status: 'pending', attempt: 1, queueAt, startAt, priority: ro.priority, group: ro.group }, groupId);
        await pushEnvelope({ id, type, groupId, input: codecFor(type).stringify(input), queueAt, startAt, attempt: 1, priority: ro.priority, group: ro.group, tags: ro.tags, retry: ro.retry, deadline: ro.deadline, parent: meta?.parent, dependents: meta?.dependents }, Math.max(0, startAt - queueAt));
      } catch (err) {
        await undoHold(groupId); // the item never made it onto the queue → release the hold so the group can still settle
        throw err;
      }
      stats.queued(type, queueAt);
      emit({ kind: 'queued', id, type, groupId, parent: meta?.parent, dependents: meta?.dependents, at: queueAt });
    })();
  };
  /** Submit a built {@link Work} (used by the result-apply walk), carrying its parent/dependents metadata and inherited tags. */
  const submitWork = (work: Work, groupId: string, options?: WorkInstanceOptions, meta?: { parent?: string; dependents?: readonly string[]; tags?: readonly string[] }): Promise<void> => {
    const ro = resolveOptions(work.type, work.input, options);
    const tags = mergeTags(meta?.tags, ro.tags);
    return submitQueued(work.id, work.type, work.input, groupId, { ...ro, tags: tags.length ? tags : undefined }, meta);
  };

  /* ---- delivery handoff: a retry/reschedule moves the item onto a fresh message ---- */
  /** The key holding the live re-pushed delivery (`<seq>:<token>`) of one item's life; absent while the first delivery is live. */
  const liveKey = (env: Envelope): string => k(`live:${env.id}:${env.queueAt}`);

  /**
   * Move an item's life from its current delivery onto a fresh message `next` (a retry or a reschedule),
   * pending again with `next`'s attempt/startAt. With a leased delivery `p` the order is:
   *
   * 1. push the successor, stamped `seq + 1` and a fresh token — it exists, but is not live yet;
   * 2. commit: record `<seq + 1>:<token>` as the life's live delivery;
   * 3. ack the current delivery.
   *
   * {@link deliveryGuard} runs only the live delivery: an older `seq` (or the same `seq` with another
   * token) is dropped, and a newer one waits until it is committed. So a crash before step 2 leaves the
   * current delivery live (it is redelivered and runs; the uncommitted successor waits, then is dropped
   * once that run hands off or ends), and a crash after step 2 leaves only the successor runnable (the
   * redelivered current one is dropped). A failing step 1 or 2 hands the current delivery back
   * (`q.fail`, due after `delay`) and rethrows; a failing ack is reported (the guard drops the redelivery).
   * Without a lease (a `skipQueue` first run) there is no current delivery: the message is just pushed.
   */
  const handoff = async (p: PulledWork | null, env: Envelope, q: Queue | null, next: Envelope, delay: number): Promise<void> => {
    const seq = (env.seq ?? 0) + 1;
    const successor: Envelope = p && q ? { ...next, seq, token: genId() } : next;
    try {
      await setState({ id: next.id, type: next.type, status: 'pending', attempt: next.attempt, queueAt: next.queueAt, startAt: next.startAt, priority: next.priority, group: next.group }, next.groupId);
      await pushEnvelope(successor, delay); // 1. the successor exists (a pop before the commit waits)
      if (p && q) {await port(() => Promise.resolve(store.set(liveKey(env), `${seq}:${successor.token}`, RESULT_TTL)));} // 2. commit
    } catch (err) {
      if (p && q) {await Promise.resolve(q.fail(p, delay)).catch(() => undefined);} // the current delivery stays live (a lapsed lease redelivers it anyway)
      throw err;
    }
    if (p && q) {await port(() => Promise.resolve(q.ack(p))).catch((err: unknown) => report(err, 'queue'));} // 3. drop the superseded delivery
  };

  /**
   * Decide whether a leased delivery is the live one of its item's life (see {@link handoff}): `'run'` it,
   * `'stale'` (superseded — drop it) or `'early'` (a successor whose handoff is not committed yet — retry
   * shortly). The first delivery on its first receive cannot have been superseded (a handoff needs a run
   * of it first), so it costs no store read.
   */
  const deliveryGuard = async (p: PulledWork, env: Envelope): Promise<'run' | 'stale' | 'early'> => {
    if (env.seq === undefined && p.attempt <= 1) {return 'run';}
    const live = await Promise.resolve(store.get(liveKey(env)));
    const cut = live?.indexOf(':') ?? 0;
    const [liveSeq, liveToken] = live === undefined ? [0, undefined] : [Number(live.slice(0, cut)), live.slice(cut + 1)];
    const seq = env.seq ?? 0;
    if (seq > liveSeq) {return 'early';}
    return seq === liveSeq && env.token === liveToken ? 'run' : 'stale';
  };

  /** Re-enter the queue for a retry: a fresh delivery with `attempt + 1` and a recomputed `startAt`, via {@link handoff}. */
  const rePush = (p: PulledWork | null, env: Envelope, q: Queue | null, delay: number): Promise<void> =>
    handoff(p, env, q, { ...env, attempt: env.attempt + 1, startAt: now() + delay }, delay);

  const submitImpl = (a: Work | string, b?: unknown, c?: unknown): { id: string; type: string; groupId: string; ready: Promise<void> } => {
    const fromName = typeof a === 'string';
    const id = fromName ? newId() : (a as Work).id;
    const type = fromName ? a : (a as Work).type;
    const input = fromName ? b : (a as Work).input;
    const qOpts = (fromName ? c : b) as WorkInstanceOptions | undefined;
    const groupId = newId();
    const ro = resolveOptions(type, input, qOpts);
    const ready = ro.skipQueue ? runImmediate(id, type, input, groupId, ro) : submitQueued(id, type, input, groupId, ro);
    return { id, type, groupId, ready };
  };
  const enqueueImpl = (a: Work | string, b?: unknown, c?: unknown): WorkHandle<unknown, unknown> => {
    const { id, type, groupId, ready } = submitImpl(a, b, c);
    return makeHandle(id, type, groupId, ready);
  };
  /** Enqueue by type + raw input (a schedule's fire); resolves once the item is on the queue, rejects if that failed. */
  const enqueueRaw = (type: string, input: unknown): Promise<void> => submitImpl(type, input).ready;

  /* ---- distributed wait handles (queued) ---- */
  const makeHandle = (id: string, type: string, groupId: string, ready: Promise<void>): WorkHandle<unknown, unknown> => {
    const markWaiting = (): Promise<unknown> => Promise.resolve(store.setIfNotExists(k(`wait:${groupId}`), '1', WAIT_TTL));
    const result = async (): Promise<unknown> => {
      await ready;
      await markWaiting();
      return waitForItem(id, type);
    };
    const group = async (): Promise<unknown> => {
      await ready;
      await markWaiting();
      return waitForGroup(groupId);
    };
    const cancel = async (reason?: string): Promise<boolean> => {
      await ready.catch(() => undefined); // an enqueue that failed left nothing to cancel; cancelWork reports that
      return cancelWork(id, reason);
    };
    const handle = { id, groupId, result, group, cancel, then: (onF?: ((v: unknown) => unknown) | null, onR?: ((e: unknown) => unknown) | null) => group().then(onF, onR) };
    return handle as unknown as WorkHandle<unknown, unknown>; // internal cast: a PromiseLike whose `then` resolves the group
  };

  const waitForItem = (id: string, type: string): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const teardown: (() => void)[] = [];
      const cleanup = (): void => {
        settled = true;
        for (const t of teardown) {t();}
      };
      const check = async (): Promise<void> => {
        if (settled) {return;}
        const res = await Promise.resolve(store.get(k(`result:${id}`)));
        if (res !== undefined) {
          cleanup();
          resolve(codecFor(type).parse(res));
          return;
        }
        const err = await Promise.resolve(store.get(k(`item:${id}:error`)));
        if (err !== undefined) {
          cleanup();
          reject(new Error(err));
          return;
        }
        const cancelled = await Promise.resolve(store.get(k(`item:${id}:cancelled`)));
        if (cancelled !== undefined) {
          cleanup();
          reject(new WorkCancelledError(id, parseCancel(cancelled).reason));
        }
      };
      teardown.push(
        pubsub.subscribe((m) => {
          try {
            const e = JSON.parse(m) as { kind?: string; id?: string };
            if (e.kind === 'done' && e.id === id) {void check();}
          } catch {
            /* ignore */
          }
        }),
      );
      const poll = setInterval(() => void check(), WAIT_POLL);
      unref(poll);
      teardown.push(() => clearInterval(poll));
      void check();
    });

  const waitForGroup = (groupId: string): Promise<unknown> =>
    new Promise<unknown>((resolve) => {
      let settled = false;
      const teardown: (() => void)[] = [];
      const cleanup = (): void => {
        settled = true;
        for (const t of teardown) {t();}
      };
      const check = async (): Promise<void> => {
        if (settled) {return;}
        if ((await Promise.resolve(store.get(k(`group:${groupId}:done`)))) === undefined) {return;}
        cleanup();
        const r = await Promise.resolve(store.get(k(`group:${groupId}:result`)));
        resolve(r === undefined ? undefined : globalCodec.parse(r));
      };
      teardown.push(
        pubsub.subscribe((m) => {
          try {
            const e = JSON.parse(m) as { kind?: string; groupId?: string };
            if (e.kind === 'group-done' && e.groupId === groupId) {void check();}
          } catch {
            /* ignore */
          }
        }),
      );
      const poll = setInterval(() => void check(), WAIT_POLL);
      unref(poll);
      teardown.push(() => clearInterval(poll));
      void check();
    });

  /* ---- orphan-group hook ---- */
  const maybeUnhandled = (groupId: string): void => {
    if (!opts.unhandledWorkGroup) {return;}
    const t = setTimeout(async () => {
      if (!(await Promise.resolve(store.setIfNotExists(k(`group-handled:${groupId}`), '1', RESULT_TTL)))) {return;}
      if ((await Promise.resolve(store.get(k(`wait:${groupId}`)))) !== undefined) {return;} // someone waited
      const r = await Promise.resolve(store.get(k(`group:${groupId}:result`)));
      const states = [...(groupIndex.get(groupId)?.values() ?? [])];
      opts.unhandledWorkGroup?.({ groupId, lastResult: r === undefined ? undefined : globalCodec.parse(r), states });
    }, UNHANDLED_GRACE);
    unref(t);
  };

  /* ---- active set (polled + accepted, will not be skipped) ---- */
  interface ActiveInternal {
    id: string;
    type: string;
    groupId: string;
    status: 'pending' | 'running';
    attempt: number;
    priority: number;
    group?: string;
    queueAt: number;
    startAt: number;
    runAt?: number;
  }
  const activeMap = new Map<string, ActiveInternal>();

  /* ---- skip-queue: run the first attempt now; retries re-enqueue durably ---- */
  /**
   * `skipQueue`: hand the first attempt straight to the doer (no queue hop, no lease,
   * no heartbeat) for low latency. State/results/group still go through the store, and
   * a **failure re-enqueues** the item (attempt + 1) onto the durable queue — so the
   * retry survives a crash and any instance in the fleet can pick it up. (The first run
   * itself is best-effort: that's the latency-for-durability trade `skipQueue` makes.)
   */
  const runImmediate = (id: string, type: string, input: unknown, groupId: string, ro: Resolved): Promise<void> => {
    const queueAt = now();
    const startAt = ro.runAt ?? queueAt + ro.delay;
    const builder = registry.get(type);
    const env: Envelope = { id, type, groupId, input: codecFor(type).stringify(input), queueAt, startAt, attempt: 1, priority: ro.priority, group: ro.group, tags: ro.tags, retry: ro.retry };
    return (async () => {
      await groupIncr(groupId, +1); // acquire a group hold
      try {
        await setState({ id, type, status: 'pending', attempt: 1, queueAt, startAt, priority: ro.priority, group: ro.group }, groupId);
        stats.queued(type, queueAt);
        emit({ kind: 'queued', id, type, groupId, at: queueAt });
      } catch (err) {
        await undoHold(groupId); // never enqueued/dispatched → release the hold so the group can still settle
        throw err;
      }
      // committed past here: a terminal path (the dead-letter, or the dispatched run via `release`) settles the hold
      if (!builder) {
        await deadLetterItem(null, env, `unknown work type: ${type}`, null);
        return;
      }
      const release = claim(env, null, null);
      try {
        doerFor(type).do(() => execute(null, env, input, builder.def, null, release)); // the run owns `release` on success
      } catch (err) {
        // only on a synchronous handoff failure (the run won't happen) — reclaim the claim + roll back the hold.
        release();
        await undoHold(groupId);
        throw err;
      }
    })();
  };

  /* ---- cancellation ---- */
  const cancelKey = (id: string): string => k(`cancel:${id}`);
  const parseCancel = (raw: string): CancelRequest => {
    try {
      const v = JSON.parse(raw) as { reason?: unknown };
      return typeof v.reason === 'string' ? { reason: v.reason } : {};
    } catch {
      return {};
    }
  };
  /** Cancel requests heard for items this instance holds (by a local `cancel`, pub/sub, or a heartbeat read). */
  const heardCancels = new Map<string, CancelRequest>();
  /** The abort controller behind each running item's `ctx.signal`. */
  const runningControllers = new Map<string, AbortController>();
  /** Record a cancel for an item this instance holds, and abort its run if it is running. */
  const hearCancel = (id: string, request: CancelRequest): void => {
    if (!activeMap.has(id)) {return;} // not ours: whoever holds it (or the next delivery) reads the store
    heardCancels.set(id, request);
    runningControllers.get(id)?.abort(new WorkCancelledError(id, request.reason));
  };
  /** Whether `cancel` was called for an item: heard locally, else read from the store (a read error counts as no). */
  const cancelRequested = async (id: string): Promise<CancelRequest | null> => {
    const heard = heardCancels.get(id);
    if (heard) {return heard;}
    try {
      const raw = await Promise.resolve(store.get(cancelKey(id)));
      return raw === undefined ? null : parseCancel(raw);
    } catch (err) {
      report(err, 'commit');
      return null;
    }
  };
  /**
   * End an item's life as `'cancelled'` (if it has not ended yet) and drop its delivery. A run that lost the race to
   * a cancel that already ended it re-writes the cancelled state, since its own `running` write may have landed after.
   */
  const cancelItem = async (p: PulledWork | null, info: ItemInfo, q: Queue | null, request: CancelRequest, runAt?: number): Promise<void> => {
    const at = now();
    const state = { id: info.id, type: info.type, status: 'cancelled', attempt: info.attempt, queueAt: info.queueAt, startAt: info.startAt, runAt, endAt: at, priority: info.priority, group: info.group } as const;
    if (await endOnce(info, 'cancelled')) {
      stats.cancelled(info.type);
      await port(() => Promise.resolve(store.set(k(`item:${info.id}:cancelled`), JSON.stringify(request), RESULT_TTL)));
      await setState(state, info.groupId);
      notify({ kind: 'done', id: info.id, groupId: info.groupId, cancelled: true });
      emit({ kind: 'cancelled', id: info.id, type: info.type, groupId: info.groupId, reason: request.reason, parent: info.parent, dependents: info.dependents, at });
      await settleGroup(info.groupId);
    } else if ((await Promise.resolve(store.get(endKey(info)))) === 'cancelled') {
      await setState(state, info.groupId);
    }
    if (p && q) {await port(() => Promise.resolve(q.ack(p)));}
  };
  /** {@link WorkSystem.cancel}: request the cancel fleet-wide, and end a queued item at once. */
  const cancelWork = async (id: string, reason?: string): Promise<boolean> => {
    const state = await readState(id);
    if (!state || TERMINAL_STATUS.has(state.status)) {return false;}
    const request: CancelRequest = reason === undefined ? {} : { reason };
    await port(() => Promise.resolve(store.setIfNotExists(cancelKey(id), JSON.stringify(request), RESULT_TTL)));
    notify({ kind: 'cancel', id, reason }); // whichever instance holds it aborts the run
    hearCancel(id, request);
    // queued, delayed or waiting on a retry, and not held here: end it now (a later delivery just acks)
    if (state.status === 'pending' && !activeMap.has(id)) {
      await cancelItem(null, { ...state, priority: state.priority ?? 0 }, null, request);
    }
    return true;
  };
  /* ---- holds and removal by tag (queues that support them) ---- */
  /** The registry's queues that have `method`; throws when none does. */
  const queuesWith = <M extends 'hold' | 'release' | 'holds' | 'remove'>(method: M): (Queue & Required<Pick<Queue, M>>)[] => {
    const found = distinctQueues().filter((q): q is Queue & Required<Pick<Queue, M>> => typeof q[method] === 'function');
    if (!found.length) {throw new Error(`no queue of this work system supports "${method}"`);}
    return found;
  };
  const holdTag = async (tag: string, info?: unknown): Promise<void> => {
    await Promise.all(queuesWith('hold').map((q) => port(() => Promise.resolve(q.hold(tag, info)))));
  };
  const releaseTag = async (tag: string): Promise<void> => {
    await Promise.all(queuesWith('release').map((q) => port(() => Promise.resolve(q.release(tag)))));
    notify({ kind: 'wake' }); // idle workers poll at once (a lost message only costs a poll interval)
  };
  const heldTags = async (): Promise<QueueHold[]> => {
    const lists = await Promise.all(queuesWith('holds').map((q) => Promise.resolve(q.holds())));
    const byTag = new Map<string, QueueHold>();
    for (const h of lists.flat()) {
      if (!byTag.has(h.tag)) {byTag.set(h.tag, h);}
    }
    return [...byTag.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1));
  };
  /**
   * End the life behind an item removed from its queue as `'cancelled'`. Resolves `undefined` when there was nothing to
   * end: an unreadable body, a superseded delivery, or a life that had already finished. A failure puts the item back
   * (flagged as cancelled, so a worker that pops it ends it) and rethrows.
   */
  const cancelRemoved = async ({ body, tags }: RemovedItem, request: CancelRequest): Promise<CancelledWork | undefined> => {
    let env: Envelope;
    try {
      env = JSON.parse(body) as Envelope;
    } catch {
      return undefined;
    }
    try {
      if ((await deliveryGuard({ body, handle: null, attempt: 2 }, env)) === 'stale') {return undefined;}
      if ((await Promise.resolve(store.get(endKey(env)))) !== undefined) {return undefined;}
      await port(() => Promise.resolve(store.setIfNotExists(cancelKey(env.id), JSON.stringify(request), RESULT_TTL)));
      notify({ kind: 'cancel', id: env.id, reason: request.reason }); // a delivery of this life leased elsewhere aborts
      hearCancel(env.id, request);
      await cancelItem(null, env, null, request);
      return { id: env.id, type: env.type, groupId: env.groupId, input: decodeInput(env), tags, body };
    } catch (err) {
      try {
        await pushEnvelope(env, Math.max(0, env.startAt - now()));
      } catch (e) {
        report(e, 'queue');
      }
      throw err;
    }
  };
  /** A removed item's input as its handler would see it, or `undefined` when it cannot be decoded here. */
  const decodeInput = (env: Envelope): unknown => {
    try {
      return codecFor(env.type).parse(env.input);
    } catch {
      return undefined;
    }
  };
  /** {@link WorkSystem.cancelQueued}. */
  const cancelQueued = async (filter: Omit<QueueRemoveFilter, 'limit'>, options?: string | CancelQueuedOptions): Promise<number> => {
    assertRemoveFilter(filter);
    const { reason, onRemoved }: CancelQueuedOptions = typeof options === 'string' ? { reason: options } : (options ?? {});
    const request: CancelRequest = reason === undefined ? {} : { reason };
    let cancelled = 0;
    for (const q of queuesWith('remove')) {
      for (;;) {
        const removed = await Promise.resolve(q.remove({ tags: filter.tags, anyTag: filter.anyTag, limit: CANCEL_BATCH }));
        const ended = await Promise.allSettled(removed.map((item) => cancelRemoved(item, request)));
        const items = ended.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
        cancelled += items.length;
        if (items.length) {await onRemoved?.(items);} // reported even when another item of the batch failed
        const failed = ended.find((r) => r.status === 'rejected');
        if (failed) {throw failed.reason;}
        if (removed.length < CANCEL_BATCH) {break;}
      }
    }
    return cancelled;
  };

  let unsubscribeCancels: (() => void) | null = null;
  const listenForCancels = (): void => {
    unsubscribeCancels ??= pubsub.subscribe((m) => {
      try {
        const e = JSON.parse(m) as { kind?: string; id?: unknown; reason?: unknown };
        if (e.kind === 'cancel' && typeof e.id === 'string') {hearCancel(e.id, typeof e.reason === 'string' ? { reason: e.reason } : {});}
        else if (e.kind === 'wake') {napper.wake();} // held work was released
      } catch {
        /* ignore foreign messages */
      }
    });
  };

  /* ---- processing ---- */
  /**
   * Keep a leased item's lease (and its heartbeat key) alive on the **queue it came from**, and pick up a cancel
   * request a lost pub/sub message didn't deliver.
   */
  const startHeartbeat = (p: PulledWork, id: string, q: Queue): ReturnType<typeof setInterval> => {
    const hb = setInterval(() => {
      void Promise.resolve(q.heartbeat(p, visibility));
      void Promise.resolve(store.set(k(`hb:${id}`), String(now()), visibility));
      void cancelRequested(id).then((request) => {
        if (request) {hearCancel(id, request);}
      });
    }, heartbeatEvery);
    unref(hb);
    return hb;
  };

  /**
   * Acquire the per-item processing state — register it in the active set and (if leased) start its
   * heartbeat — and return the **paired teardown** that clears the heartbeat and drops it from the
   * active set. This closure is the *sole owner* of that state: whoever runs the item passes the
   * returned `release` to {@link scoped}, so it is torn down on every path and can never drift/leak.
   * (A `skipQueue` item has no lease `p`/`q`, so no heartbeat.)
   */
  const claim = (env: Envelope, p: PulledWork | null, q: Queue | null): (() => void) => {
    activeMap.set(env.id, { id: env.id, type: env.type, groupId: env.groupId, status: 'pending', attempt: env.attempt, priority: env.priority, group: env.group, queueAt: env.queueAt, startAt: env.startAt });
    stats.claimed(env.type); // pending + active gauges up (+ peak)
    const hb = p && q ? startHeartbeat(p, env.id, q) : null;
    return () => {
      if (hb) {clearInterval(hb);}
      const wasRunning = activeMap.get(env.id)?.status === 'running'; // which gauge to decrement
      activeMap.delete(env.id);
      stats.released(env.type, wasRunning);
    };
  };

  /**
   * Re-enqueue an item to become runnable at `startAt` **without advancing its attempt** — a
   * reschedule, not a retry. It **pushes a fresh message, then acks the current delivery**
   * ({@link handoff}), so a backend's per-message delivery count (e.g. SQS `ApproximateReceiveCount`)
   * **resets** — a scheduled item that bounces (re-deferred each poll until due) can never trip the
   * backend's native redrive/DLQ. Returns the resolved `startAt`.
   */
  const reschedule = async (p: PulledWork | null, env: Envelope, q: Queue | null, startAt: number): Promise<number> => {
    await handoff(p, env, q, { ...env, startAt }, Math.max(0, startAt - now())); // SAME attempt — a reschedule is not a failed delivery
    return startAt;
  };

  /** A handler/classifier-initiated deferral: {@link reschedule} the item to `runAt` and emit a `deferred` event. */
  const deferItem = async (p: PulledWork | null, env: Envelope, q: Queue | null, runAt: number): Promise<void> => {
    const startAt = await reschedule(p, env, q, Math.max(runAt, now()));
    const at = now();
    stats.deferred(env.type, startAt - at);
    emit({ kind: 'deferred', id: env.id, type: env.type, groupId: env.groupId, runAt: startAt, at });
  };

  const deadLetterItem = async (p: PulledWork | null, env: Envelope, error: string, q: Queue | null, runAt?: number): Promise<void> => {
    if (!(await endOnce(env, 'dead'))) {
      if (p && q) {await port(() => Promise.resolve(q.ack(p)));} // this life already ended (e.g. cancelled)
      return;
    }
    const at = now();
    stats.failed(env.type, at, runAt === undefined ? undefined : at - runAt, at - env.queueAt, env.attempt); // no runAt → never ran (unknown type / bad input): no errorTime
    await port(() => Promise.resolve(store.set(k(`item:${env.id}:error`), error, RESULT_TTL)));
    await setState({ id: env.id, type: env.type, status: 'dead', attempt: env.attempt, error, queueAt: env.queueAt, startAt: env.startAt, runAt, endAt: at, priority: env.priority, group: env.group }, env.groupId);
    if (p && q) {
      await Promise.resolve(q.deadLetter?.(p.body, error));
      await port(() => Promise.resolve(q.ack(p)));
    }
    notify({ kind: 'done', id: env.id, groupId: env.groupId, error }); // detached wake
    emit({ kind: 'failed', id: env.id, type: env.type, groupId: env.groupId, attempt: env.attempt, error, willRetry: false, parent: env.parent, dependents: env.dependents, at });
    await settleGroup(env.groupId);
  };

  /** Whether an item is past its deadline (so it should expire rather than run or retry). */
  const expired = (env: Envelope): boolean => env.deadline !== undefined && now() > env.deadline;

  /** Terminal expiry: like a dead-letter, but emits `'expired'` (the item didn't start+finish by its deadline). */
  const expireItem = async (p: PulledWork | null, env: Envelope, q: Queue | null): Promise<void> => {
    if (!(await endOnce(env, 'dead'))) {
      if (p && q) {await port(() => Promise.resolve(q.ack(p)));} // this life already ended (e.g. cancelled)
      return;
    }
    const at = now();
    const error = 'deadline exceeded';
    stats.expired(env.type);
    await port(() => Promise.resolve(store.set(k(`item:${env.id}:error`), error, RESULT_TTL)));
    await setState({ id: env.id, type: env.type, status: 'dead', attempt: env.attempt, error, queueAt: env.queueAt, startAt: env.startAt, endAt: at, priority: env.priority, group: env.group }, env.groupId);
    if (p && q) {
      await Promise.resolve(q.deadLetter?.(p.body, error));
      await port(() => Promise.resolve(q.ack(p)));
    }
    notify({ kind: 'done', id: env.id, groupId: env.groupId, error });
    emit({ kind: 'expired', id: env.id, type: env.type, groupId: env.groupId, deadline: env.deadline!, parent: env.parent, dependents: env.dependents, at });
    await settleGroup(env.groupId);
  };

  /** The synchronous part of marking running (the active-map flip) — kept on the critical path. */
  const markRunningSync = (env: Envelope, runAt: number): void => {
    stats.started(env.type, runAt, runAt - env.startAt); // poll lag (runAt − this delivery's scheduled startAt); flips pending→running
    const a = activeMap.get(env.id);
    if (a) {
      a.status = 'running';
      a.runAt = runAt;
    }
  };
  /** The async part (persist the `running` state + emit `started`) — can run **alongside** the handler. */
  const persistRunning = async (env: Envelope, runAt: number): Promise<void> => {
    await setState({ id: env.id, type: env.type, status: 'running', attempt: env.attempt, queueAt: env.queueAt, startAt: env.startAt, runAt, priority: env.priority, group: env.group }, env.groupId);
    emit({ kind: 'started', id: env.id, type: env.type, groupId: env.groupId, attempt: env.attempt, parent: env.parent, dependents: env.dependents, at: runAt });
  };
  const markRunning = async (env: Envelope, runAt: number): Promise<void> => {
    markRunningSync(env, runAt);
    await persistRunning(env, runAt);
  };

  const finishSuccess = async (p: PulledWork | null, env: Envelope, runAt: number, output: unknown, q: Queue | null): Promise<void> => {
    if (!(await endOnce(env, 'success'))) {
      if (p && q) {await port(() => Promise.resolve(q.ack(p)));} // this life already ended (cancelled, or a duplicate delivery)
      return;
    }
    const at = now();
    stats.succeeded(env.type, at, at - runAt, at - env.queueAt, env.attempt);
    await port(() => Promise.resolve(store.set(k(`result:${env.id}`), codecFor(env.type).stringify(output), RESULT_TTL)));
    await setState(
      { id: env.id, type: env.type, status: 'success', attempt: env.attempt, result: output, queueAt: env.queueAt, startAt: env.startAt, runAt, endAt: at, priority: env.priority, group: env.group },
      env.groupId,
    );
    if (p && q) {await port(() => Promise.resolve(q.ack(p)));}
    notify({ kind: 'done', id: env.id, groupId: env.groupId }); // detached wake; the doer slot frees without waiting on pub/sub
    emit({ kind: 'succeeded', id: env.id, type: env.type, groupId: env.groupId, attempt: env.attempt, result: output, parent: env.parent, dependents: env.dependents, at });
    await settleGroup(env.groupId);
  };

  const finishFailure = async (p: PulledWork | null, env: Envelope, runAt: number, err: unknown, q: Queue | null): Promise<void> => {
    if (env.attempt < attemptsOf(env.retry)) {
      const delay = backoff(env.attempt, env.retry, random);
      // stop retrying once the deadline is passed — or if the next attempt would land past it
      if (env.deadline !== undefined && now() + delay > env.deadline) {
        await expireItem(p, env, q);
        return;
      }
      stats.retried(env.type);
      emit({ kind: 'failed', id: env.id, type: env.type, groupId: env.groupId, attempt: env.attempt, error: errString(err), willRetry: true, parent: env.parent, dependents: env.dependents, at: now() });
      await rePush(p, env, q, delay); // re-enter the queue (attempt + 1), then drop this delivery — retry = re-enqueue, durable + fleet-wide
    } else {
      await deadLetterItem(p, env, errString(err), q, runAt);
    }
  };

  /** Ask the per-type (else system) {@link FailureClassifier} what a handler error means; a throwing classifier falls back to the default. */
  const classifyFailure = async (err: unknown, env: Envelope): Promise<FailureDecision | undefined> => {
    const decide = registry.get(env.type)?.def.options.onFailure ?? opts.onFailure;
    if (!decide) {return undefined;}
    try {
      return (await decide(err, { id: env.id, type: env.type, attempt: env.attempt, attempts: attemptsOf(env.retry) })) ?? undefined;
    } catch (e) {
      report(e, 'commit'); // a throwing classifier never decides — fall back to retry/dead-letter
      return undefined;
    }
  };

  /**
   * Decide what a handler/batch failure does — the single owner of failure routing for both single and
   * batched items. Explicit throws win (`WorkDelayError` → reschedule, `RetryAbort` → dead-letter now);
   * otherwise the {@link classifyFailure} hook may `'abort'` or reschedule a `{ delay }`/`{ runAt }`
   * (e.g. a rate limit — re-queued **without** advancing `attempt`); the default is retry/dead-letter.
   */
  const handleFailure = async (p: PulledWork | null, env: Envelope, runAt: number, err: unknown, q: Queue | null): Promise<void> => {
    if (err instanceof WorkDelayError) {
      await deferItem(p, env, q, resolveRunAt(err.when)); // "not yet" → reschedule, attempt unchanged
      return;
    }
    if (err instanceof RetryAbort) {
      await deadLetterItem(p, env, errString(err.cause ?? err), q, runAt); // "permanent" → dead-letter now, no churn through retries
      return;
    }
    const decision = await classifyFailure(err, env);
    if (decision === 'abort') {
      await deadLetterItem(p, env, errString(err), q, runAt);
      return;
    }
    if (decision !== undefined && decision !== 'retry') {
      const runLater = 'runAt' in decision ? decision.runAt : now() + decision.delay; // re-queue without counting a retry
      await deferItem(p, env, q, runLater);
      return;
    }
    await finishFailure(p, env, runAt, err, q); // 'retry' / no decision → backoff retry (then dead-letter when exhausted)
  };

  /** Write a group-result contribution: `final` locks it; `append` folds into the existing value (read-modify-write, best-effort under concurrency). */
  const writeGroupResult = async (groupId: string, value: unknown, final: boolean, append?: (existing: unknown) => unknown): Promise<void> => {
    const resultKey = k(`group:${groupId}:result`);
    const finalKey = k(`group:${groupId}:final`);
    if ((await Promise.resolve(store.get(finalKey))) !== undefined) {return;} // a `final` contributor already locked it
    let toWrite = value;
    if (append) {
      const ex = await Promise.resolve(store.get(resultKey));
      toWrite = append(ex === undefined ? undefined : globalCodec.parse(ex));
    }
    await port(() => Promise.resolve(store.set(resultKey, globalCodec.stringify(toWrite), RESULT_TTL)).then(() => undefined));
    if (final) {await port(() => Promise.resolve(store.set(finalKey, '1', RESULT_TTL)).then(() => undefined));}
  };

  /**
   * Run the returned WorkResult tree: enqueue works, build native dependencies (`.next`), write group
   * contributions. `assignDeps` (the `on` list when this is a fired dependency) tags non-dependency
   * children's `dependents`.
   */
  const applyNode = (node: WRNode, env: Envelope, pending: Promise<void>[], assignDeps?: readonly string[]): void => {
    const d = node.data;
    if (d.kind === 'void') {return;}
    if (d.kind === 'result') {
      pending.push(writeGroupResult(env.groupId, d.value, d.final, d.append));
      return;
    }
    for (const item of d.items) {
      if (isWR(item)) {applyNode(item, env, pending, assignDeps);}
      else {pending.push(submitWork(item, env.groupId, d.options, { parent: env.id, dependents: item.type === DEPENDENCY_TYPE ? undefined : assignDeps, tags: env.tags }));}
    }
    for (const chain of d.chains) {
      const dep = dependency({ on: workIdsOf(chain.on), queue: chain.queue as Work[], config: chain.condition });
      pending.push(submitWork(dep, env.groupId, chain.options, { parent: env.id, tags: env.tags }));
    }
  };

  /** Strict-return: every created WorkResult must be reachable from the returned `root` (else it silently does nothing). */
  const reachableCheck = (root: WRNode, created: Set<WRNode>): void => {
    const seen = new Set<WRNode>();
    const walk = (n: WRNode): void => {
      if (seen.has(n)) {return;}
      seen.add(n);
      if (n.data.kind === 'queue') {for (const it of n.data.items) {if (isWR(it)) {walk(it);}}}
    };
    walk(root);
    for (const n of created) {
      if (!seen.has(n)) {throw new Error(`work "${root.data.kind}" created a ctx.queue()/result()/void() that was not returned (set strictReturn:false to allow detached instructions)`);}
    }
  };

  /**
   * The task handed to a doer: run a single item (leased from queue `q`, or `skipQueue` with `p`/`q`
   * null). `release` is the {@link claim} teardown — {@link scoped} runs it in `finally`, so the
   * active-set entry + heartbeat are always cleaned up regardless of how the run ends. The handler
   * returns a {@link WorkResult}; we then apply its tree (enqueue children, write group contributions).
   */
  const execute = (p: PulledWork | null, env: Envelope, input: unknown, def: AnyWorkBuilder['def'], q: Queue | null, release: () => void): Promise<void> => {
    const controller = new AbortController();
    runningControllers.set(env.id, controller);
    const releaseRun = (): void => {
      runningControllers.delete(env.id);
      heardCancels.delete(env.id);
      release();
    };
    return scoped(releaseRun, async () => {
      const early = heardCancels.get(env.id); // cancelled while waiting for a doer slot
      if (early) {
        await cancelItem(p, env, q, early).catch((err: unknown) => report(err, 'commit'));
        return;
      }
      const runAt = now();
      markRunningSync(env, runAt); // flip the active-map entry synchronously (cheap, on the critical path)...
      // ...but persist the `running` state + emit `started` ALONGSIDE the handler.
      const running = persistRunning(env, runAt).catch((err: unknown) => report(err, 'commit'));
      const created = new Set<WRNode>();
      const ctx = makeContext({ id: env.id, groupId: env.groupId, attempt: env.attempt, parent: env.parent, dependents: env.dependents }, created, controller.signal);
      let ret: WRNode;
      try {
        const logCtx = merge(opts.logContext?.(input, env.type), def.options.logContext?.(input as never));
        const out: unknown = await logWith(logCtx, () => Promise.resolve(def.handler(input as never, ctx)));
        if (!isWR(out)) {throw new Error(`work "${env.type}" handler must return a WorkResult — ctx.result(...), ctx.queue(...), or ctx.void()`);}
        if (def.options.strictReturn ?? strictReturnDefault) {reachableCheck(out, created);}
        ret = out;
      } catch (err) {
        await running; // order the 'running' write before the terminal/deferred state
        const request = await cancelRequested(env.id);
        // the doer swallows a rejected task, so a routing error is reported here
        if (request) {await cancelItem(p, env, q, request, runAt).catch((e: unknown) => report(e, 'commit'));}
        else {await handleFailure(p, env, runAt, err, q).catch((e: unknown) => report(e, 'queue'));}
        return;
      }
      // cancelled while it ran: discard the result (queue no children) and end cancelled
      const request = await cancelRequested(env.id);
      if (request) {
        await running;
        await cancelItem(p, env, q, request, runAt).catch((err: unknown) => report(err, 'commit'));
        return;
      }
      let itemValue: unknown;
      try {
        const pending: Promise<void>[] = [];
        // a fired dependency tags its queued works' `dependents` with the ids it waited on
        const assignDeps = env.type === DEPENDENCY_TYPE ? (input as { on?: readonly string[] }).on : undefined;
        applyNode(ret, env, pending, assignDeps); // enqueue children + write group contributions
        await Promise.all(pending); // ensure they landed before settling this item
        itemValue = ret.data.kind === 'result' ? ret.data.value : undefined; // `.result()` value (void for a queue/void root)
      } catch (err) {
        await running; // order the 'running' write before the terminal/deferred state
        await handleFailure(p, env, runAt, err, q).catch((e: unknown) => report(e, 'queue'));
        return;
      }
      // the handler succeeded — recording that is best-effort: a store/ack/pub-sub error here must
      // NOT re-run the handler (which would duplicate its work). Report it instead of retrying.
      try {
        await running;
        await finishSuccess(p, env, runAt, itemValue, q);
      } catch (err) {
        report(err, 'commit');
      }
    });
  };

  /* ---- batching ---- */
  interface BatchItem {
    readonly p: PulledWork;
    readonly env: Envelope;
    readonly input: unknown;
    readonly release: () => void; // the claim teardown (heartbeat + active-set) for this item
    readonly q: Queue; // the queue this item was leased from (for ack/fail)
  }
  type BatchConfigLoose = NonNullable<AnyWorkBuilder['def']['batch']>;

  const executeBatch = (items: readonly BatchItem[], batch: BatchConfigLoose): Promise<void> =>
    scoped(
      () => {
        for (const it of items) {it.release();} // tear down every item's claim, always
      },
      async () => {
        const runAt = now();
        await Promise.all(items.map((it) => markRunning(it.env, runAt)));
        let outputs: unknown[];
        try {
          const ran = await Promise.resolve(batch.run(items.map((it) => it.input) as never));
          if (!Array.isArray(ran) || ran.length !== items.length) {
            throw new Error(`batch "${items[0]?.env.type}" returned ${Array.isArray(ran) ? ran.length : 'a non-array'} outputs for ${items.length} inputs`);
          }
          outputs = ran;
        } catch (err) {
          await Promise.all(items.map((it) => handleFailure(it.p, it.env, runAt, err, it.q).catch((e: unknown) => report(e, 'queue')))); // each item routed independently (reschedule / dead-letter / retry)
          return;
        }
        // each item succeeded — its value is also a group contribution (last-to-finish). Best-effort: must not re-run the batch.
        await Promise.all(
          items.map((it, i) =>
            Promise.resolve(writeGroupResult(it.env.groupId, outputs[i], false))
              .then(() => finishSuccess(it.p, it.env, runAt, outputs[i], it.q))
              .catch((err: unknown) => report(err, 'commit')),
          ),
        );
      },
    );

  interface Batcher {
    available(): number;
    add(item: BatchItem): void;
    flushAll(): void;
  }
  const batchers = new Map<string, Batcher>();
  const batcherFor = (type: string): Batcher => {
    let b = batchers.get(type);
    if (!b) {
      const config = registry.get(type)!.def.batch!;
      const doer = doerFor(type);
      const buffer: BatchItem[] = [];
      let timer: ReturnType<typeof setTimeout> | null = null;
      const flush = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (buffer.length === 0) {return;}
        const items = buffer.splice(0);
        try {
          doer.do(() => executeBatch(items, config), { createdAt: items[0]!.env.queueAt }); // executeBatch owns the claims on success
        } catch (err) {
          // only on a synchronous handoff failure (executeBatch won't run) — reclaim every claim.
          for (const it of items) {it.release();}
          report(err, 'queue');
        }
      };
      b = {
        available: () => (doer.available() <= 0 ? 0 : Math.max(0, config.size - buffer.length)),
        add: (item) => {
          buffer.push(item);
          if (buffer.length >= config.size) {flush();}
          else if (!timer) {
            timer = setTimeout(flush, config.maxWait);
            unref(timer);
          }
        },
        flushAll: flush,
      };
      batchers.set(type, b);
    }
    return b;
  };

  /**
   * Parse + validate an item leased from queue `q` and route it to a batcher or doer. Returns `true`
   * if it **started** the item, `false` if it put it back (early/not-due, affinity decline, saturated
   * doer/batcher, unknown type) or dropped it — the loop uses this to keep pulling vs back off.
   */
  const accept = async (p: PulledWork, q: Queue): Promise<boolean> => {
    let env: Envelope;
    try {
      env = JSON.parse(p.body) as Envelope;
    } catch {
      await Promise.resolve(q.ack(p)); // unparseable — drop it
      return false;
    }

    // a superseded delivery (its retry/reschedule took over) never runs; an uncommitted successor waits
    const live = await deliveryGuard(p, env);
    if (live === 'early' && (await Promise.resolve(store.get(endKey(env)))) === undefined) {
      await Promise.resolve(q.fail(p, pollInterval));
      return false;
    }
    if (live !== 'run') {
      await port(() => Promise.resolve(q.ack(p))); // stale, or early in a life that already ended
      return false;
    }

    // cancelled while queued (the cancel may have ended it already; this just drops the delivery)
    const request = await cancelRequested(env.id);
    if (request) {
      await cancelItem(p, env, q, request);
      return false;
    }

    // past its deadline before it could start+finish → expire it (no run, no retry).
    if (expired(env)) {
      await expireItem(p, env, q);
      return false;
    }

    // not due yet — a backend that couldn't honor a long delay returned it early; re-push it fresh
    // (NOT `q.fail`/ChangeMessageVisibility) until `startAt`, so the receive count resets and the
    // backend's native redrive can't dead-letter a still-scheduled item. Not a retry, no event.
    const due = now();
    if (env.startAt - due > SCHED_TOLERANCE) {
      await reschedule(p, env, q, env.startAt);
      stats.rescheduled(env.type, env.startAt - due);
      return false;
    }

    const { id, type, groupId } = env;
    const builder = registry.get(type);
    if (!builder) {
      if (env.attempt >= attemptsOf(env.retry)) {await deadLetterItem(p, env, `unknown work type: ${type}`, q);}
      else {await Promise.resolve(q.fail(p, UNKNOWN_TYPE_DELAY));} // another instance may know it
      return false;
    }
    let input: unknown;
    try {
      input = codecFor(type).parse(env.input);
    } catch (e) {
      await deadLetterItem(p, env, `bad input: ${errString(e)}`, q);
      return false;
    }

    // instance affinity — decline here (deferred ~one poll cycle) so another instance picks it up
    if (opts.accept && !opts.accept({ id, type, groupId, attempt: env.attempt, input })) {
      await Promise.resolve(q.fail(p, pollInterval));
      return false;
    }

    // batched types accumulate in a batcher (which feeds the doer one batch at a time)
    if (builder.def.batch) {
      const batcher = batcherFor(type);
      if (batcher.available() <= 0) {
        await Promise.resolve(q.fail(p, pollInterval));
        return false;
      }
      batcher.add({ p, env, input, release: claim(env, p, q), q }); // claim owns the active-entry + heartbeat; executeBatch releases it
      return true;
    }

    const doer = doerFor(type);
    if (doer.available() <= 0) {
      await Promise.resolve(q.fail(p, pollInterval)); // doer saturated — try again shortly / elsewhere
      return false;
    }
    const release = claim(env, p, q);
    try {
      // hand `release` to the dispatched run, which owns it from here (runs it in its own `finally`).
      doer.do(() => execute(p, env, input, builder.def, q, release), { group: env.group, priority: env.priority, createdAt: env.queueAt });
    } catch (err) {
      // ONLY on a synchronous handoff failure: `execute` will never run, so reclaim the claim here.
      // (NOT a `finally` — on success that would tear down the heartbeat/active entry before `execute` runs.)
      release();
      throw err;
    }
    return true;
  };

  /**
   * Redrive up to `redriveCount` bodies from the configured {@link WorkSystemOptions.dlq} back onto
   * their type's queue as **fresh** work — `attempt` reset to 1 (full retry budget), `queueAt`/`startAt`
   * = now, a fresh group hold re-opened — then ack each off the DLQ. Called only when the normal queues
   * are idle and capacity is free. An unparseable body is dropped (acked); a re-queue failure leaves the
   * body leased on the DLQ to retry on a later idle tick. Returns how many were moved.
   */
  const redriveCount = opts.redriveCount ?? REDRIVE_DEFAULT;
  const redriveFromDLQ = async (): Promise<number> => {
    const dlq = opts.dlq;
    if (!dlq || redriveCount <= 0) {return 0;}
    const pulled = await Promise.resolve(dlq.pop(redriveCount, visibility));
    let moved = 0;
    for (const p of pulled) {
      let env: Envelope;
      try {
        env = JSON.parse(p.body) as Envelope;
      } catch {
        await Promise.resolve(dlq.ack(p)).catch((err: unknown) => report(err, 'queue')); // drop a poison body rather than loop on it
        continue;
      }
      const at = now();
      const { seq: _seq, token: _token, ...body } = env;
      const fresh: Envelope = { ...body, attempt: 1, queueAt: at, startAt: at }; // re-enter as new work (a first delivery) with a full retry budget
      try {
        await groupIncr(env.groupId, +1); // re-open a group hold so the re-run settles correctly
        try {
          await setState({ id: env.id, type: env.type, status: 'pending', attempt: 1, queueAt: at, startAt: at, priority: env.priority, group: env.group }, env.groupId);
          await pushEnvelope(fresh, 0);
        } catch (err) {
          await undoHold(env.groupId);
          throw err;
        }
        await port(() => Promise.resolve(dlq.ack(p))); // only remove from the DLQ once safely re-queued
        stats.queued(env.type, at);
        emit({ kind: 'queued', id: env.id, type: env.type, groupId: env.groupId, at });
        moved += 1;
      } catch (err) {
        report(err, 'queue'); // re-queue failed — leave it leased on the DLQ to retry on a later idle tick
      }
    }
    return moved;
  };

  /* ---- worker loop ---- */
  let running = false;
  let loopPromise: Promise<void> | null = null;
  const napper = new Napper(); // the poll loop's idle waits; stop() wakes it
  const scheduleCancels = new Set<() => void>();

  const pollCount = (): number => {
    const sources = new Set<{ available(): number }>([globalDoer]);
    for (const b of registry.values()) {
      if (b.def.batch) {sources.add(batcherFor(b.type));}
      else if (b.def.options.doer) {sources.add(b.def.options.doer);}
    }
    let n = 0;
    for (const s of sources) {n += s.available();}
    return Math.min(POLL_BATCH_CAP, n);
  };

  let pollCursor = 0; // round-robin start across queues, so no queue is consistently polled last

  /* ---- sustained-backlog watch (optional): fire while the loop stays continuously behind ---- */
  const backlogWatch = opts.onBacklog !== undefined && opts.backlogAfterMs !== undefined;
  let backedUpSince: number | null = null;
  let backlogTimer: ReturnType<typeof setTimeout> | null = null;
  const armBacklog = (ms: number): void => {
    backlogTimer = setTimeout(() => void fireBacklog(), ms);
    unref(backlogTimer);
  };
  /** Sum {@link Queue.size} across the queues that expose it; `undefined` if none do. Best-effort. */
  const queuedDepth = async (): Promise<number | undefined> => {
    let total = 0;
    let any = false;
    for (const q of distinctQueues()) {
      if (typeof q.size !== 'function') {continue;}
      try {
        const s = await q.size();
        if (Number.isFinite(s)) {
          total += s;
          any = true;
        }
      } catch {
        /* size is best-effort — a backend hiccup must not break the alarm */
      }
    }
    return any ? total : undefined;
  };
  async function fireBacklog(): Promise<void> {
    const since = backedUpSince!; // non-null: the timer is cleared the moment the loop catches up
    const queued = await queuedDepth();
    if (backedUpSince === null) {return;} // loop caught up while we were measuring — don't fire
    try {
      opts.onBacklog!({ active: activeMap.size, backedUpForMs: now() - since, queued });
    } catch {
      /* an observer must never disrupt the loop */
    }
    if (opts.backlogEveryMs !== undefined) {armBacklog(opts.backlogEveryMs);} // keep notifying while behind
    else {backlogTimer = null;} // fire-once per episode
  }
  // Called each loop tick with whether the engine is failing to keep up (can't pull, or a full queue remains).
  const syncBacklog = (behind: boolean): void => {
    if (!backlogWatch) {return;}
    if (behind) {
      if (backedUpSince === null) {
        backedUpSince = now();
        armBacklog(opts.backlogAfterMs!);
      }
    } else if (backedUpSince !== null) {
      backedUpSince = null;
      if (backlogTimer) {
        clearTimeout(backlogTimer);
        backlogTimer = null;
      }
    }
  };

  /** The loop's wait between polls: none once stopping (a pop in flight when `stop()` ran), else a nap `stop()` can end. */
  const idle = (ms: number): Promise<void> => (running ? napper.nap(ms) : Promise.resolve());
  const loop = async (): Promise<void> => {
    while (running) {
      try {
        // dynamic backpressure: skip taking work (even with free capacity) while the hook asks us to wait.
        // build the stats context lazily — only when a hook is set (a snapshot allocates per tick).
        const pause = (opts.backpressure ? await opts.backpressure({ metrics: stats.metrics, active: activeMap.size }) : 0) ?? 0;
        if (pause > 0) {
          await idle(pause);
          continue;
        }
        const n = pollCount();
        if (n <= 0) {
          syncBacklog(true); // doers saturated — can't take more work
          await idle(pollInterval);
          continue;
        }
        // poll EVERY distinct queue each tick (a fair share apiece) so a flood on one queue can't
        // starve types on another; rotate which queue leads.
        const qs = distinctQueues();
        const share = Math.max(1, Math.ceil(n / qs.length));
        let accepted = 0;
        let anyFull = false;
        let pulledTotal = 0;
        for (let i = 0; i < qs.length; i++) {
          const q = qs[(pollCursor + i) % qs.length]!;
          const pulled = await Promise.resolve(q.pop(share, visibility));
          pulledTotal += pulled.length;
          if (pulled.length >= share) {anyFull = true;} // this queue had at least a full share → more likely waiting
          const started = await Promise.all(pulled.map((p) => accept(p, q).catch((err: unknown) => (report(err, 'queue'), false)))); // a routing error never tears down the loop
          accepted += started.filter(Boolean).length;
        }
        pollCursor = (pollCursor + 1) % qs.length;
        syncBacklog(anyFull); // a queue still returning a full share ⇒ more waiting than we're draining
        // the normal queues are idle (nothing pulled) and a DLQ is configured → redrive some dead work
        // back onto the flow, then loop immediately to pick it up.
        if (pulledTotal === 0 && opts.dlq && (await redriveFromDLQ()) > 0) {continue;}
        // keep pulling immediately only while a queue is saturated AND we're actually starting work;
        // back off when a full round started nothing (only over-capacity/not-due work is available).
        if (accepted === 0 || !anyFull) {await idle(pollInterval);}
      } catch (err) {
        report(err, 'queue'); // a poll/queue error never tears down the loop — sleep and retry
        await idle(pollInterval);
      }
    }
  };

  /* ---- built-in dependency type (queued, non-blocking, dead-letters on timeout) ---- */
  registry.set(DEPENDENCY_TYPE, defineWork(DEPENDENCY_TYPE, dependencyHandler, { retry: { attempts: DEP_RETRY_ATTEMPTS }, strictReturn: false }));

  /* ---- public surface ---- */
  const start = (): void => {
    if (running) {return;}
    running = true;
    listenForCancels();
    loopPromise = loop();
  };
  const stop = async (): Promise<void> => {
    running = false;
    napper.wake(); // end the loop's idle wait so it sees `running` and exits now
    unsubscribeCancels?.();
    unsubscribeCancels = null;
    backedUpSince = null;
    if (backlogTimer) {
      clearTimeout(backlogTimer);
      backlogTimer = null;
    }
    for (const cancel of scheduleCancels) {cancel();}
    scheduleCancels.clear();
    await loopPromise?.catch(() => {});
    loopPromise = null;
    for (const b of batchers.values()) {b.flushAll();} // flush partial batches so their items settle
    const drained = Promise.all([...allDoers()].map((d) => d.done())).then(() => undefined);
    await Promise.race([drained, sleep(STOP_DRAIN)]);
  };
  const allDoers = (): Set<Doer> => {
    const set = new Set<Doer>([globalDoer]);
    for (const b of registry.values()) {
      const d = b.def.options.doer;
      if (d) {set.add(d);}
    }
    return set;
  };

  const schedule = (config: ScheduleConfig): (() => void) => {
    const cancel = startSchedule(config, { store, now, enqueueRaw, report: (err) => report(err, 'schedule'), prefix, tick: SCHED_TICK, leaseTtl: SCHED_LEASE_TTL });
    scheduleCancels.add(cancel);
    return () => {
      cancel();
      scheduleCancels.delete(cancel);
    };
  };

  const active = (): ActiveWork[] => [...activeMap.values()].map((a) => ({ ...a }));

  const api = {
    enqueue: enqueueImpl as unknown as WorkSystem<Defs>['enqueue'], // internal cast: one impl behind the two typed overloads
    schedule,
    cancel: cancelWork,
    cancelQueued,
    hold: holdTag,
    release: releaseTag,
    holds: heldTags,
    start,
    stop,
    list: () => Promise.resolve([...allStates.values()]),
    active,
    stats: (): StatValue[] => stats.metrics.list(),
    metrics: stats.metrics,
    backend,
  };

  if (opts.autoStart !== false) {start();}
  return api;
}
