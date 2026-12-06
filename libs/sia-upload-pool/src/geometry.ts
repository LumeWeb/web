/**
 * Sia slab geometry, as physical constants.
 *
 * A slab is one sector per shard across 10 data and 20 parity shards, so an
 * upload allocates the whole slab in shard buffers before it reads a byte. A
 * partial slab is padded: the trailing space stays in the slab as dead space.
 */

export const SECTOR_BYTES = 4 * 1024 * 1024;
export const DATA_SHARDS = 10;
export const PARITY_SHARDS = 20;
export const TOTAL_SHARDS = DATA_SHARDS + PARITY_SHARDS;
/** Payload one slab carries. Matches the SDK's `optimalDataSize()`. */
export const OPTIMAL_DATA_BYTES = SECTOR_BYTES * DATA_SHARDS;
/** Buffered bytes one slab occupies while it is being filled. */
export const SLAB_BYTES = SECTOR_BYTES * TOTAL_SHARDS;
/** Payload one group fills before a second commit is worth opening. */
export const DEFAULT_GROUP_BYTES = OPTIMAL_DATA_BYTES * 4;

/**
 * What one commit is expected to hold, for budget arithmetic only.
 *
 * The SDK replaces the shard buffers at every slab boundary: the finished set
 * goes to the upload task while a fresh, zeroed set starts filling. A commit
 * therefore holds the depth it asks for plus one more set.
 */
export function commitPeakBytes(slabDepth: number): number {
  return (Math.max(1, Math.floor(slabDepth)) + 1) * SLAB_BYTES;
}
