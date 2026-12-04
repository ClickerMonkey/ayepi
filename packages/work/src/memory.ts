/**
 * # In-memory backend
 *
 * A zero-dependency implementation of all three {@link Backend} ports that
 * **simulates the distributed protocol** — visibility-timeout leases with
 * heartbeat-driven redelivery, TTL'd store with an atomic `setIfNotExists`, and
 * in-process fanout. Share one backend between several `createWork` instances to model
 * a multi-pod deployment in tests, and inject `now` to drive time deterministically.
 *
 * The {@link memoryQueue} can additionally be **file-backed** (`file: './work-queue.json'`)
 * so pending work survives a process restart — single-process durability without standing up
 * Redis/SQS. State is written atomically (temp file + rename) after every mutation; on startup
 * the file is reloaded and any in-flight (leased) item is redelivered, since the worker that
 * held its lease is gone.
 *
 * @module
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Backend, Store, PubSub, PulledWork, Queue, QueueFilter, QueueHold, QueuedItem, QueueListOptions, QueueRemoveFilter, QueueUpdate, RemovedItem, StoreKeysOptions } from './ports';
import { assertRemoveFilter, compareQueued, DEFAULT_LIST_LIMIT, listCursor, mergeTags, parseListCursor, queuePriority, type QueueClassifier, type QueuePosition } from './tags';
import { assertDeletePrefix } from './prefix';
import { uuid, type Clock } from './internal';

/** Options shared by the in-memory ports (mainly the injectable clock). */
export interface MemoryOptions {
  /** Clock injection for deterministic tests (default `Date.now`). */
  readonly now?: Clock;
}

/**
 * The minimal **synchronous** filesystem surface the file-backed {@link memoryQueue} uses.
 * `node:fs` satisfies it (the default); tests inject their own. Writes are synchronous so the
 * queue's own synchronous operations stay synchronous.
 */
export interface QueueFsLike {
  /** Read a file's contents, or `undefined` when it doesn't exist. */
  readFile(path: string): string | undefined;
  /** Write (overwrite) a file. */
  writeFile(path: string, data: string): void;
  /** Rename a file (used for an atomic temp → target swap). */
  rename(from: string, to: string): void;
  /** Ensure a directory exists (recursive; called once before the first write). */
  mkdir(path: string): void;
}

/** The default {@link QueueFsLike}, backed by synchronous `node:fs`. */
const nodeQueueFs: QueueFsLike = {
  readFile: (p) => (existsSync(p) ? readFileSync(p, 'utf8') : undefined),
  writeFile: (p, d) => writeFileSync(p, d),
  rename: (a, b) => renameSync(a, b),
  mkdir: (p) => void mkdirSync(p, { recursive: true }),
};

/* ---- pub/sub ---- */

/** Options for {@link memoryPubSub}. */
export interface MemoryPubSubOptions {
  /** Observe a listener that threw (default: ignored). It never stops the other listeners or fails the publish. */
  readonly onError?: (err: unknown) => void;
}

/**
 * In-process {@link PubSub} (the `localBroker` shape). Share one instance across
 * engines to fan a publish out to every "pod".
 */
export function memoryPubSub(opts: MemoryPubSubOptions = {}): PubSub {
  const listeners = new Set<(m: string) => void>();
  return {
    publish(m) {
      for (const l of [...listeners]) { // copy: a listener may unsubscribe mid-dispatch
        try {
          l(m);
        } catch (err) {
          opts.onError?.(err);
        }
      }
    },
    subscribe(l) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}

/* ---- key/value store ---- */

interface Entry {
  value: string;
  expires?: number;
}

/**
 * In-memory {@link Store} with lazy TTL expiry and an atomic {@link Store.setIfNotExists}.
 * The compare-and-set every distributed claim relies on.
 */
export function memoryStore(opts: MemoryOptions = {}): Store {
  const now = opts.now ?? Date.now;
  const map = new Map<string, Entry>();
  const live = (key: string): Entry | undefined => {
    const e = map.get(key);
    if (!e) {return undefined;}
    if (e.expires !== undefined && e.expires <= now()) {
      map.delete(key);
      return undefined;
    }
    return e;
  };
  return {
    get: (key) => live(key)?.value,
    set: (key, value, ttl) => void map.set(key, { value, expires: ttl ? now() + ttl : undefined }),
    delete: (key) => void map.delete(key),
    setIfNotExists: (key, value, ttl) => {
      if (live(key)) {return false;}
      map.set(key, { value, expires: ttl ? now() + ttl : undefined });
      return true;
    },
    increment: (key, by, ttl) => {
      const cur = Number(live(key)?.value ?? '0') + by;
      map.set(key, { value: String(cur), expires: ttl ? now() + ttl : undefined });
      return cur;
    },
    keys: (prefix, o: StoreKeysOptions = {}) =>
      [...map.keys()]
        .filter((key) => key.startsWith(prefix) && (o.after === undefined || key > o.after) && live(key))
        .sort()
        .slice(0, o.limit ?? DEFAULT_LIST_LIMIT),
    deletePrefix: (prefix) => {
      assertDeletePrefix(prefix);
      let gone = 0;
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix) && map.delete(key)) {gone += 1;}
      }
      return gone;
    },
  };
}

/* ---- queue ---- */

interface QItem {
  body: string;
  /** Earliest time the item may be leased (delay / retry backoff). */
  visibleAt: number;
  /** The current lease's expiry, if leased. */
  leaseUntil?: number;
  /** The current lease token; only the holder may heartbeat/ack/fail. */
  leaseToken?: string;
  /** Completed (failed/expired) deliveries so far; the next delivery is `attempt + 1`. */
  attempt: number;
  /** Idempotency key (drops duplicate pushes while pending). */
  dedupeKey?: string;
  /** Position in push order. */
  seq?: number;
  /** When it was pushed (epoch ms). */
  createdAt?: number;
  /** Lease order, higher first (absent = 0). */
  priority?: number;
  tags?: string[];
}

/** Dead-lettered bodies, exposed for inspection in tests via {@link MemoryQueue.dead}. */
export interface DeadLettered {
  readonly body: string;
  readonly error: string;
}

/** A {@link Queue} plus the in-memory extras tests reach for (its operations are synchronous). */
export interface MemoryQueue extends Queue {
  /** Hold a tag; see `QueueHolds`. */
  hold(tag: string, info?: unknown): void;
  release(tag: string): void;
  holds(): QueueHold[];
  /** Query and remove by tag; see `QueueQueries`. */
  count(filter?: QueueFilter): number;
  countBy(prefix: string): Record<string, number>;
  list(options?: QueueListOptions): QueuedItem[];
  update(id: string, changes: QueueUpdate): boolean;
  remove(filter: QueueRemoveFilter): RemovedItem[];
  /** How many bodies are dead-lettered. */
  deadCount(): number;
  /** Lease up to `max` visible items (synchronous — reclaims expired leases first). */
  pop(max: number, visibility: number): PulledWork[];
  /** Items currently moved to the dead-letter sink. */
  readonly dead: readonly DeadLettered[];
  /** Count of items still in the queue (leased or visible). */
  size(): number;
}

/** File-persistence options for {@link memoryQueue} — single-process durability. */
export interface MemoryQueuePersistence {
  /**
   * Persist the queue (pending items + dead-letter sink) to this file so work survives a
   * process restart. Writes are atomic (a temp file is renamed over the target) and happen
   * after every mutation. On startup the file is reloaded. Omit for a pure in-memory queue.
   */
  readonly file?: string;
  /** Injected filesystem (default synchronous `node:fs`). For tests, or a custom backing store. */
  readonly fs?: QueueFsLike;
  /**
   * Observe a (best-effort) persistence error — a load that found a corrupt file, or a failed
   * write. Persistence never throws into the engine: the in-memory state stays authoritative
   * for the running process and the failure is reported here. Off by default; must not throw.
   */
  readonly onError?: (err: unknown) => void;
}

/** Options for {@link memoryQueue}: the shared clock, optional file {@link MemoryQueuePersistence}, priority and tags. */
export interface MemoryQueueOptions extends MemoryOptions, MemoryQueuePersistence {
  /** Lease higher `PushOptions.priority` first (default true); false = push order only. */
  readonly priority?: boolean;
  /** Derive tags from each body at `push`, added to `PushOptions.tags`. */
  readonly classify?: QueueClassifier;
}

/** The persisted file shape — the durable slice of a {@link memoryQueue}. */
interface PersistedQueue {
  readonly items: QItem[];
  readonly dead: DeadLettered[];
  readonly holds?: QueueHold[];
}

/**
 * In-memory {@link Queue} with visibility-timeout leasing. `pop` first **reclaims**
 * items whose lease expired (a dead worker → redelivery, `attempt++`), then leases
 * fresh visible items. `ack`/`heartbeat`/`fail` are token-gated, so a stale worker
 * whose lease already lapsed cannot ack work another worker now owns.
 *
 * Pass `file` to make it **durable**: state is reloaded on construction and rewritten
 * atomically after every mutation. A heartbeat is *not* persisted (lease expiry is
 * reset on reload anyway), so steady-state heartbeating doesn't touch the disk.
 */
export function memoryQueue(opts: MemoryQueueOptions = {}): MemoryQueue {
  const now = opts.now ?? Date.now;
  const items: QItem[] = [];
  const dead: DeadLettered[] = [];
  const held = new Map<string, QueueHold>();
  let seq = 0;
  const find = (token: unknown): QItem | undefined => items.find((i) => i.leaseToken === token);

  /* ---- optional file persistence ---- */
  const file = opts.file;
  const fs = opts.fs ?? nodeQueueFs;
  const tmpFile = file !== undefined ? `${file}.tmp` : '';
  let dirEnsured = false;
  const report = (err: unknown): void => {
    try {
      opts.onError?.(err);
    } catch {
      /* persistence reporting must never disrupt the queue */
    }
  };
  const persist = (): void => {
    if (file === undefined) {return;}
    try {
      if (!dirEnsured) {
        const dir = dirname(file);
        if (dir !== '.') {fs.mkdir(dir);} // dirname() yields '.' for a bare filename — nothing to create
        dirEnsured = true;
      }
      fs.writeFile(tmpFile, JSON.stringify({ items, dead, holds: [...held.values()] } satisfies PersistedQueue));
      fs.rename(tmpFile, file); // atomic swap — a crash mid-write can't corrupt the target
    } catch (err) {
      report(err); // best-effort: the running queue is unaffected
    }
  };
  const load = (): void => {
    if (file === undefined) {return;}
    let raw: string | undefined;
    try {
      raw = fs.readFile(file);
    } catch (err) {
      report(err);
      return;
    }
    if (raw === undefined) {return;} // no prior file → start empty
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedQueue>;
      for (const i of parsed.items ?? []) {
        if (i.leaseToken !== undefined) {
          // an in-flight delivery whose worker is gone → redeliver (its lease is spent)
          i.leaseToken = undefined;
          i.leaseUntil = undefined;
          i.attempt += 1;
          i.visibleAt = now();
        }
        i.seq ??= seq + 1;
        i.createdAt ??= i.visibleAt;
        seq = Math.max(seq, i.seq);
        items.push(i);
      }
      for (const d of parsed.dead ?? []) {dead.push(d);}
      for (const h of parsed.holds ?? []) {held.set(h.tag, h);}
    } catch (err) {
      report(err); // corrupt file → start empty rather than crash
    }
  };
  load();

  const isHeld = (i: QItem): boolean => held.size > 0 && (i.tags?.some((t) => held.has(t)) ?? false);
  const liveLease = (i: QItem, t: number): boolean => i.leaseToken !== undefined && i.leaseUntil !== undefined && i.leaseUntil > t;
  const position = (i: QItem): QueuePosition => ({ id: i.seq!, priority: i.priority ?? 0, visibleAt: i.leaseToken ? i.leaseUntil! : i.visibleAt });
  const matches = (i: QItem, f: QueueFilter, t: number): boolean => {
    const has = (tag: string): boolean => i.tags?.includes(tag) ?? false;
    if (f.tags && !f.tags.every(has)) {return false;}
    if (f.anyTag && !f.anyTag.some(has)) {return false;}
    const leased = liveLease(i, t);
    if (f.leased !== undefined && f.leased !== leased) {return false;}
    const { priority, visibleAt } = position(i);
    if (f.minPriority !== undefined && priority < f.minPriority) {return false;}
    if (f.maxPriority !== undefined && priority > f.maxPriority) {return false;}
    if (f.visibleAfter !== undefined && visibleAt <= f.visibleAfter) {return false;}
    if (f.visibleBefore !== undefined && visibleAt >= f.visibleBefore) {return false;}
    return f.visible === undefined || f.visible === (!leased && i.visibleAt <= t);
  };
  const describe = (i: QItem, t: number, o: QueueListOptions): QueuedItem => {
    const at = position(i);
    return {
      id: String(i.seq),
      tags: [...(i.tags ?? [])],
      priority: at.priority,
      attempt: i.leaseToken ? i.attempt + 1 : i.attempt, // a token (live or lapsed) is a delivery not yet counted
      leased: liveLease(i, t),
      visibleAt: at.visibleAt,
      createdAt: i.createdAt!,
      cursor: listCursor(o.order ?? 'id', at),
      ...(o.bodies ? { body: i.body } : {}),
    };
  };

  return {
    dead,
    size: () => items.length,
    push(body, o) {
      if (o?.dedupeKey && items.some((i) => i.dedupeKey === o.dedupeKey)) {return;}
      const tags = mergeTags(o?.tags, opts.classify?.(body));
      const priority = opts.priority === false ? 0 : queuePriority(o?.priority);
      const t = now();
      items.push({ body, visibleAt: t + (o?.delay ?? 0), attempt: 0, dedupeKey: o?.dedupeKey, seq: ++seq, createdAt: t, ...(priority ? { priority } : {}), ...(tags.length ? { tags } : {}) });
      persist();
    },
    pop(max, visibility) {
      const t = now();
      let changed = false;
      // reclaim expired leases first (missed-heartbeat redelivery)
      for (const i of items) {
        if (i.leaseToken && i.leaseUntil !== undefined && i.leaseUntil <= t) {
          i.leaseToken = undefined;
          i.leaseUntil = undefined;
          i.attempt += 1;
          changed = true;
        }
      }
      const out: PulledWork[] = [];
      const ready = items.filter((i) => !i.leaseToken && i.visibleAt <= t && !isHeld(i));
      if (opts.priority !== false) {ready.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));} // stable: push order within a priority
      for (const i of ready) {
        if (out.length >= max) {break;}
        const token = uuid();
        i.leaseToken = token;
        i.leaseUntil = t + visibility;
        out.push({ body: i.body, handle: token, attempt: i.attempt + 1 });
        changed = true;
      }
      if (changed) {persist();} // skip the disk on an idle poll that leased nothing
      return out;
    },
    heartbeat(p, visibility) {
      const i = find(p.handle);
      if (i) {i.leaseUntil = now() + visibility;} // not persisted — lease expiry is reset on reload
    },
    ack(p) {
      const idx = items.findIndex((i) => i.leaseToken === p.handle);
      if (idx >= 0) {
        items.splice(idx, 1); // token-gated: a stale lease no longer matches
        persist();
      }
    },
    fail(p, delay) {
      const i = find(p.handle);
      if (!i) {return;}
      i.leaseToken = undefined;
      i.leaseUntil = undefined;
      i.attempt = p.attempt; // this delivery is spent; next pop is attempt + 1
      i.visibleAt = now() + (delay ?? 0);
      persist();
    },
    deadLetter(body, error) {
      dead.push({ body, error });
      persist();
    },
    hold(tag, info) {
      held.set(tag, { tag, ...(info === undefined ? {} : { info }), createdAt: held.get(tag)?.createdAt ?? now() });
      persist();
    },
    release(tag) {
      if (held.delete(tag)) {persist();}
    },
    holds: () => [...held.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1)),
    count(filter = {}) {
      const t = now();
      return items.filter((i) => matches(i, filter, t)).length;
    },
    countBy(prefix) {
      const out: Record<string, number> = {};
      for (const i of items) {
        for (const tag of i.tags ?? []) {
          if (tag.startsWith(prefix)) {out[tag] = (out[tag] ?? 0) + 1;}
        }
      }
      return out;
    },
    list(o = {}) {
      const t = now();
      const order = o.order ?? 'id';
      const after = o.after === undefined ? undefined : parseListCursor(order, o.after);
      return items
        .filter((i) => matches(i, o, t) && (!after || compareQueued(order, position(i), after) > 0))
        .sort((a, b) => compareQueued(order, position(a), position(b)))
        .slice(0, o.limit ?? DEFAULT_LIST_LIMIT)
        .map((i) => describe(i, t, o));
    },
    update(id, changes) {
      const i = items.find((x) => String(x.seq) === id);
      if (!i || liveLease(i, now())) {return false;}
      if (changes.body !== undefined) {i.body = changes.body;}
      if (changes.tags !== undefined) {i.tags = mergeTags(changes.tags);}
      if (changes.priority !== undefined && opts.priority !== false) {i.priority = queuePriority(changes.priority);}
      persist();
      return true;
    },
    deadCount: () => dead.length,
    remove(filter) {
      assertRemoveFilter(filter);
      const t = now();
      const gone = items.filter((i) => matches(i, { tags: filter.tags, anyTag: filter.anyTag, leased: false }, t)).slice(0, filter.limit ?? items.length);
      for (const i of gone) {items.splice(items.indexOf(i), 1);}
      if (gone.length) {persist();}
      return gone.map((i) => ({ id: String(i.seq), body: i.body, tags: [...(i.tags ?? [])] }));
    },
  };
}

/* ---- bundle ---- */

/** Options for {@link memoryBackend}: the shared clock plus optional queue file persistence. */
export interface MemoryBackendOptions extends MemoryOptions {
  /**
   * File-persistence for the bundled queue (the store and pub/sub stay purely in-memory).
   * Pass `{ file: '…' }` to make pending work survive a process restart.
   */
  readonly queue?: MemoryQueuePersistence;
}

/**
 * The three in-memory ports together, sharing one clock. The default backend when
 * `createWork()` is called with no ports.
 *
 * @example A two-pod test on one shared backend:
 * ```ts
 * const backend = memoryBackend()
 * const podA = createWork({ ...backend, work: [add] })
 * const podB = createWork({ ...backend, work: [add] })
 * ```
 *
 * @example A single durable process — pending work survives a restart:
 * ```ts
 * const backend = memoryBackend({ queue: { file: './work-queue.json' } })
 * const work = createWork({ ...backend, work: [add] })
 * ```
 */
export function memoryBackend(opts: MemoryBackendOptions = {}): Backend {
  return { queue: memoryQueue({ now: opts.now, ...opts.queue }), pubsub: memoryPubSub(), store: memoryStore(opts) };
}
