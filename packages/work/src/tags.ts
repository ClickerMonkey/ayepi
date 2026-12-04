/**
 * # Queue tag helpers
 *
 * The rules every {@link Queue} with priority and tags shares, for backends to reuse.
 *
 * @module
 */

import type { QueueRemoveFilter } from './ports';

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
