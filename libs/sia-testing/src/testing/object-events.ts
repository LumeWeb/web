/** SDK-shaped object reads shared by every mock surface: one cursor rule, opaque metadata. */

export interface MockAccount {
  readonly accountKey: string;
  readonly app: MockAccountApp;
  readonly lastUsed: Date;
  readonly maxPinnedData: number;
  readonly pinnedData: number;
  readonly pinnedSize: number;
  readonly ready: boolean;
  readonly remainingStorage: number;
}
export interface MockAccountApp {
  readonly description: string;
  readonly id: string;
  readonly logoUrl: string | undefined;
  readonly name: string;
  readonly serviceUrl: string | undefined;
}
export interface MockObjectEventSummary {
  readonly deleted: boolean;
  readonly id: string;
  readonly object: MockObjectSummary | undefined;
  readonly updatedAt: Date;
}
export interface MockObjectsCursor {
  readonly after: Date;
  readonly id: string;
}
/** One current object state; metadata bytes stay opaque to this module. */
export interface MockObjectState {
  createdAt: Date;
  deleted: boolean;
  id: string;
  metadata: Uint8Array;
  size: number;
  updatedAt: Date;
}
export interface MockObjectSummary {
  readonly createdAt: Date;
  readonly id: string;
  readonly metadata: Uint8Array;
  readonly size: number;
  readonly updatedAt: Date;
}
/** Read handle shaped like the SDK's PinnedObject, without slabs or downloads. */
export interface MockObjectView {
  createdAt(): Date;
  id(): string;
  metadata(): Uint8Array;
  size(): number;
  updatedAt(): Date;
}

/**
 * Pages object events the way the SDK's objectEventSummaries does: ascending
 * by updatedAt then id, resuming strictly after the cursor's (after, id)
 * position even when that exact event has since changed, and copying metadata
 * so callers can never mutate stored state.
 */
export function objectEventSummaries(
  states: readonly MockObjectState[],
  cursor: MockObjectsCursor | null | undefined,
  limit: number,
): MockObjectEventSummary[] {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError("Limit must be a safe non-negative integer");
  const after = cursor ? cursor.after.getTime() : Number.NEGATIVE_INFINITY;
  const cursorId = cursor?.id ?? "";
  const ordered = [...states].sort(compareEvents);
  const selected: MockObjectEventSummary[] = [];
  for (const state of ordered) {
    if (selected.length === limit) break;
    const time = state.updatedAt.getTime();
    if (time < after || (time === after && state.id <= cursorId)) continue;
    selected.push({
      deleted: state.deleted,
      id: state.id,
      object: state.deleted ? undefined : objectSummary(state),
      updatedAt: new Date(time),
    });
  }
  return selected;
}
export function objectSummary(state: MockObjectState): MockObjectSummary {
  return {
    createdAt: new Date(state.createdAt.getTime()),
    id: state.id,
    metadata: new Uint8Array(state.metadata),
    size: state.size,
    updatedAt: new Date(state.updatedAt.getTime()),
  };
}
/** The view stays live against the given state; each getter copies what it returns. */
export function objectView(state: MockObjectState): MockObjectView {
  return {
    createdAt: () => new Date(state.createdAt.getTime()),
    id: () => state.id,
    metadata: () => new Uint8Array(state.metadata),
    size: () => state.size,
    updatedAt: () => new Date(state.updatedAt.getTime()),
  };
}
function compareEvents(a: MockObjectState, b: MockObjectState): number {
  return (
    a.updatedAt.getTime() - b.updatedAt.getTime() ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
