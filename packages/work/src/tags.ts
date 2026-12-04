/**
 * # Queue tag helpers
 *
 * The rules every {@link Queue} with priority and tags shares, for backends to reuse.
 *
 * @module
 */

import type { QueuedItem, QueueOrder, QueueRemoveFilter } from './ports';

/** A backend's own tag classifier: run on each body at `push`, adding to {@link PushOptions.tags}. */
export type QueueClassifier = (body: string) => readonly string[];

/** Items a {@link QueueQueries.list} page holds by default. */
export const DEFAULT_LIST_LIMIT = 100;

/** The distinct tags of the given lists, in first-seen order. */
export function mergeTags(...lists: (readonly string[] | undefined)[]): string[] {
  return [...new Set(lists.flatMap((l) => l ?? []))];
}

/** A priority to store: a finite number, else 0. */
export const queuePriority = (priority: number | undefined): number => (priority !== undefined && Number.isFinite(priority) ? priority : 0);

/** Refuse a {@link QueueQueries.remove} that names no tag, so a missing filter can't empty a queue. */
export function assertRemoveFilter(filter: QueueRemoveFilter): void {
  if (!filter.tags?.length && filter.anyTag === undefined) {throw new Error('remove needs a tag filter: tags (non-empty) or anyTag');}
}

/** The values a list position is ordered by. */
export type QueuePosition = Pick<QueuedItem, 'priority' | 'visibleAt'> & { readonly id: number };

/** The {@link QueuedItem.cursor} of an item at `p` in `order`. */
export function listCursor(order: QueueOrder, p: QueuePosition): string {
  if (order === 'next') {return `${p.priority}:${p.visibleAt}:${p.id}`;}
  return order === 'visibleAt' ? `${p.visibleAt}:${p.id}` : String(p.id);
}

/** Read a cursor {@link listCursor} wrote for the same order; anything else throws. */
export function parseListCursor(order: QueueOrder, cursor: string): QueuePosition {
  const parts = cursor.split(':').map((s) => (s.trim() === '' ? NaN : Number(s)));
  const expected = order === 'next' ? 3 : order === 'visibleAt' ? 2 : 1;
  const id = parts[expected - 1];
  if (parts.length !== expected || !parts.every(Number.isFinite) || !Number.isSafeInteger(id)) {
    throw new Error(`"${cursor}" is not a list cursor for order '${order}'`);
  }
  return {
    priority: order === 'next' ? parts[0]! : 0,
    visibleAt: order === 'next' ? parts[1]! : order === 'visibleAt' ? parts[0]! : 0,
    id: id!,
  };
}

/** Compare two positions in `order`. */
export function compareQueued(order: QueueOrder, a: QueuePosition, b: QueuePosition): number {
  if (order === 'id') {return a.id - b.id;}
  const priority = order === 'next' ? b.priority - a.priority : 0;
  return priority || a.visibleAt - b.visibleAt || a.id - b.id;
}
