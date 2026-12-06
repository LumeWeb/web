/**
 * Which files may share one destination upload.
 *
 * Sia packs objects into shared slabs, and a slab costs its payload capacity in
 * quota whether or not it is full: a packed upload pads its trailing slab. One
 * upload per file therefore writes a 40 MiB slab for a 19 KB photo. Filling a
 * group by size is what stops that, so a group is a byte question and the
 * number of files in it is whatever fits.
 *
 * The grouping is derived from the sizes the caller reviewed. Nothing here
 * reads a clock, holds a file back for better packing, or depends on what
 * already succeeded.
 */

export interface GroupableItem {
  readonly id: string;
  /** Reviewed size in bytes; a group is filled from this, not from a read. */
  readonly size: number;
}

export interface GroupingLimits {
  /** Payload one group may reach, normally four slabs. */
  readonly maxBytes: number;
  /**
   * Items one group may hold. The limit is about the person: it caps how many
   * rows a failed commit can put in front of them.
   */
  readonly maxItems: number;
}

export interface UploadGroup {
  readonly bytes: number;
  readonly items: readonly GroupableItem[];
}

/**
 * Packs largest first into the fullest group that still has room.
 *
 * Sizes come from the reviewed plan and the tiebreak is the item id, so the
 * same input always yields the same groups.
 */
export function planUploadGroups(
  items: readonly GroupableItem[],
  limits: GroupingLimits,
): UploadGroup[] {
  const maxBytes = Math.max(1, Math.floor(limits.maxBytes));
  const maxItems = Math.max(1, Math.floor(limits.maxItems));
  const open: { bytes: number; items: GroupableItem[] }[] = [];
  for (const item of [...items].sort(bySizeThenId)) {
    if (!Number.isSafeInteger(item.size) || item.size < 0)
      throw new Error(`Item size is unusable for ${item.id}`);
    // A reviewed empty file has no byte to account for, so it packs with
    // nothing and its own commit answers for it.
    if (item.size === 0) {
      open.push({ bytes: 0, items: [item] });
      continue;
    }
    // The fullest group that can still take it: first fit over descending sizes.
    let best: undefined | { bytes: number; items: GroupableItem[] };
    for (const group of open) {
      if (group.items.length >= maxItems) continue;
      if (group.bytes + item.size > maxBytes) continue;
      if (!best || group.bytes > best.bytes) best = group;
    }
    if (best) {
      best.items.push(item);
      best.bytes += item.size;
      continue;
    }
    open.push({ bytes: item.size, items: [item] });
  }
  return open
    .map((group) => ({
      bytes: group.bytes,
      items: [...group.items].sort(byId),
    }))
    .sort((left, right) => byId(left.items[0]!, right.items[0]!));
}

function byId(left: GroupableItem, right: GroupableItem): number {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function bySizeThenId(left: GroupableItem, right: GroupableItem): number {
  if (left.size !== right.size) return right.size - left.size;
  return byId(left, right);
}
