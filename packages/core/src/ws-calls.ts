/**
 * # Open ws calls
 *
 * The bookkeeping every caller-side ws link shares: which call ids are still waiting for a terminal frame, and the
 * synthetic `DISCONNECTED` frame that settles them when the socket goes away. {@link wsTransport} uses it for the
 * browser's socket and {@link peers} for the calls a server makes back over a connection, so a dropped link rejects
 * every awaited call exactly once instead of leaving it hanging.
 *
 * Zod-free (part of the `./client` entry).
 *
 * @module
 */

/** The status of a call settled locally because the link is down (there is no server response). */
export const DISCONNECTED_STATUS = 0;

/** A ws frame, parsed. Only the reserved protocol keys are read. */
export type WsFrame = Readonly<Record<string, unknown>>;

/** Parse a ws text frame into an object, or `null` when it is not a JSON object. */
export function parseFrame(raw: string): WsFrame | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as WsFrame) : null; // internal cast: a non-null, non-array JSON value is an object
  } catch {
    return null;
  }
}

/**
 * The correlation key of frames that belong to a call the **accepting** side (the server) made back over a
 * connection: the call itself, its stream chunks, its abort, its reply, and pushed events from the connecting side's
 * served spec. Calls the connecting side makes keep `id`. Each side generates the ids of its own key only, so the two
 * directions cannot collide.
 */
export const REVERSE_ID = 'rid';

/** Re-key a frame from `id` to {@link REVERSE_ID} (`null` when it has no id, e.g. a pushed event). */
export function toReverse(frame: WsFrame): string {
  const { id, ...rest } = frame;
  return JSON.stringify({ [REVERSE_ID]: typeof id === 'string' ? id : null, ...rest });
}

/** Re-key a frame from {@link REVERSE_ID} back to `id` (dropping it when it is `null`). */
export function fromReverse(frame: WsFrame): string {
  const { [REVERSE_ID]: rid, ...rest } = frame;
  return JSON.stringify(typeof rid === 'string' ? { id: rid, ...rest } : rest);
}

/** The error frame that settles call `id` locally: status {@link DISCONNECTED_STATUS}, code `DISCONNECTED`. */
export function disconnectedFrame(id: string, message: string): string {
  return JSON.stringify({ id, $status: DISCONNECTED_STATUS, $code: 'DISCONNECTED', $error: message });
}

/**
 * The close code of a socket refused for its credentials: the server took the upgrade and closed it at once, before
 * reading any frame (a browser cannot read the status of a refused upgrade, only a close code). The client signs in
 * again (its `unauthorized` hook) and reconnects; the frames it sent on that socket go out again on the next one.
 */
export const UNAUTHORIZED_CLOSE_CODE = 4401;
/** The close code of a socket whose credentials are valid but may not open it; nothing is retried. */
export const FORBIDDEN_CLOSE_CODE = 4403;

/**
 * The error frame that settles call `id` locally when its socket was refused ({@link UNAUTHORIZED_CLOSE_CODE} → 401
 * `UNAUTHORIZED`, {@link FORBIDDEN_CLOSE_CODE} → 403 `FORBIDDEN`). It carries `$final: true`: the sign-in recovery
 * already ran for it, so the client lets it through instead of recovering again.
 */
export function refusedFrame(id: string, status: 401 | 403, message: string): string {
  return JSON.stringify({ id, $status: status, $code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', $error: message, $final: true });
}

/** Whether `frame` ends a call: a response (it carries `$status`) or the `end` of an item stream. */
export function isTerminal(frame: WsFrame): boolean {
  return '$status' in frame || frame.end === true;
}

/** The ids of calls sent on one link that have not had their terminal frame yet. */
export class OpenCalls {
  readonly #ids = new Set<string>();

  /** Track a call that was just sent. */
  add(id: string): void {
    this.#ids.add(id);
  }

  /** Stop tracking a call without settling it (it is held to be sent again). */
  forget(id: string): void {
    this.#ids.delete(id);
  }

  /** Untrack the call an inbound frame belongs to when that frame is terminal. */
  settle(frame: WsFrame): void {
    if (typeof frame.id === 'string' && isTerminal(frame)) {this.#ids.delete(frame.id);}
  }

  /** Settle every open call with a `DISCONNECTED` frame through `deliver`, then forget them. */
  fail(deliver: (frame: string) => void, message: string): void {
    const ids = [...this.#ids];
    this.#ids.clear();
    for (const id of ids) {deliver(disconnectedFrame(id, message));}
  }
}
