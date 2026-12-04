/**
 * # Key prefix helpers
 *
 * The rules every `Store` with prefix operations shares, for backends to reuse.
 *
 * @module
 */

/** Refuse a `Store.deletePrefix` of the empty prefix, so a missing value can't empty a store. */
export function assertDeletePrefix(prefix: string): void {
  if (!prefix) {throw new Error('deletePrefix needs a non-empty prefix');}
}

const LAST_CODE_POINT = 0x10ffff;
const FIRST_SURROGATE = 0xd800;
const AFTER_SURROGATES = 0xe000;

/**
 * The smallest string above every string starting with `prefix`, in code point (UTF-8 byte) order: the key range
 * `prefix <= key < prefixEnd(prefix)` is exactly the prefix. `undefined` when there is no upper bound.
 */
export function prefixEnd(prefix: string): string | undefined {
  const points = Array.from(prefix);
  while (points.length) {
    const code = points.pop()!.codePointAt(0)!;
    if (code < LAST_CODE_POINT) {
      const next = code + 1 === FIRST_SURROGATE ? AFTER_SURROGATES : code + 1;
      return points.join('') + String.fromCodePoint(next);
    }
  }
  return undefined;
}
