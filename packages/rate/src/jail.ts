/**
 * # Jail — escalation for repeat offenders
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
 *
 * @module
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
