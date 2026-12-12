/**
 * Event-driven waits for the integration suites: wait for the thing itself (Redis confirming a
 * SUBSCRIBE, a message arriving), never a fixed pause that a busy machine can outlast.
 */

/** Settle with `p`, or fail naming `what` if it hasn't by `ms`: a bound on a missed event, never a pause. */
export const within = <T>(p: Promise<T>, what: string, ms = 5000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

/** Subscribe a recorder: `got` lists every message, `heard` settles on the first one. */
export const record = (subscribe: (listener: (message: string) => void) => unknown): { got: string[]; heard: Promise<void> } => {
  const got: string[] = [];
  let first: () => void = () => {};
  const heard = new Promise<void>((resolve) => (first = resolve));
  subscribe((m) => {
    got.push(m);
    first();
  });
  return { got, heard };
};
