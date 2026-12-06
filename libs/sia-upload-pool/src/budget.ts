/**
 * How many commits this device can run at once, and how deep each may buffer.
 *
 * Memory sets both figures. A commit holds the slab it is filling plus the one
 * uploading, so two commits cost two slab sets and the count follows the byte
 * budget. File size does not change the cost; concurrency multiplies it.
 */

/** What the host reports about itself. An absent field is unknown. */
export interface DeviceSignals {
  /** `navigator.hardwareConcurrency`, floored to at least 1. */
  readonly cores: number;
  /** `navigator.deviceMemory` in bytes. Coarse and rounded. */
  readonly memoryBytes?: number;
  /** `navigator.connection.saveData`: the person asked for less data use. */
  readonly saveData: boolean;
  /** `document.visibilityState === "visible"`. Reported for callers that pace their own work. */
  readonly visible: boolean;
}

/** The destination's costs and limits, supplied by its owner. */
export interface SlabGeometry {
  /** Most bytes the buffers may claim on any device. */
  readonly ceilingBytes?: number;
  /** Where the arithmetic stops being meaningful on a small device. */
  readonly floorBytes?: number;
  /** Most commits allowed in flight. The budget still decides how many fit. */
  readonly maxCommits?: number;
  /** Most slab buffers one commit will hold. */
  readonly maxSlabs?: number;
  /** Share of total device memory available for buffers. */
  readonly memoryShare?: number;
  /** Buffers one slab holds, every shard. Sia's 4 MiB times 30 is 120 MiB. */
  readonly slabBytes: number;
}

export interface WriteBudget {
  /** Bytes the whole run may use for buffers. */
  readonly bufferBytes: number;
  /** Commits allowed in flight at once. */
  readonly commits: number;
  /**
   * True when one commit's smallest peak is larger than the budget.
   *
   * Nothing lowers the cost of one commit, so the budget can only limit how many
   * run. One commit may exceed the budget; two may not.
   */
  readonly overBudget: boolean;
  /** Slab buffers one commit may hold. */
  readonly slabDepth: number;
}

/** Slab sets one commit holds beyond those it may buffer. */
const COMMIT_HEADROOM_SLABS = 1;
/** The lowest a buffer depth can go while still overlapping fill with upload. */
const MIN_SLABS = 1;
const UNKNOWN_MEMORY_BYTES = 4 * 1024 ** 3;
/**
 * Share of the device's memory the buffers may claim.
 *
 * The commit count is why the share exists: two commits hold two slab sets
 * each, so they cost four slabs, and the ceiling stops a large device from
 * reserving more than a page can use.
 */
const DEFAULT_SHARE = 1 / 16;
/** The least a budget can be: one commit. */
const ABSOLUTE_FLOOR_BYTES = 128 * 1024 ** 2;
/** The most the buffers may claim. */
const DEFAULT_CEILING_BYTES = 904 * 1024 ** 2;
const DEFAULT_MAX_SLABS = 5;
/** Three commits of two slab sets each, which is what the ceiling is sized for. */
const DEFAULT_MAX_COMMITS = 3;

interface DeviceScope {
  readonly document?: { readonly visibilityState?: string };
  readonly navigator?: {
    readonly connection?: { readonly saveData?: boolean };
    readonly deviceMemory?: number;
    readonly hardwareConcurrency?: number;
  };
}

/**
 * The floor to pass back once the allocator proves the device holds this much.
 *
 * Safari and Firefox report no memory at all, and the budget reads that silence
 * as a small device. A caller that can allocate two commits asks the allocator
 * and hands the answer to `floorBytes`.
 */
export function probeFloor(
  fits: () => boolean,
  commitBytes: number,
): number | undefined {
  return fits() ? commitBytes : undefined;
}

/** Reads what the host reports. A field the host omits stays unknown. */
export function readDeviceSignals(
  scope: DeviceScope = globalThis,
): DeviceSignals {
  const nav = scope.navigator;
  const cores = wholeAtLeast(Number(nav?.hardwareConcurrency ?? 1), 1);
  const gib = Number(nav?.deviceMemory);
  // deviceMemory is in GiB, rounded to a power of two. Zero means it declined.
  const memoryBytes =
    Number.isFinite(gib) && gib > 0 ? gib * 1024 ** 3 : undefined;
  return {
    cores,
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
    saveData: nav?.connection?.saveData === true,
    visible: scope.document?.visibilityState !== "hidden",
  };
}

/**
 * Commits this device can run, and how deep each may buffer.
 *
 * Commits are chosen first: many small files wait on per-commit work (filling,
 * sealing, pinning), so a run of them gains more from commits in flight than
 * from a deeper buffer. What the commits leave becomes depth.
 */
export function writeBudget(
  signals: DeviceSignals,
  geometry: SlabGeometry,
): WriteBudget {
  const slabBytes = wholeAtLeast(geometry.slabBytes, 1);
  const maxSlabs = wholeAtLeast(
    geometry.maxSlabs ?? DEFAULT_MAX_SLABS,
    MIN_SLABS,
  );
  const maxCommits = wholeAtLeast(
    geometry.maxCommits ?? DEFAULT_MAX_COMMITS,
    1,
  );
  const bufferBytes = bufferBudget(signals, geometry);

  const perCommitSlabs = MIN_SLABS + COMMIT_HEADROOM_SLABS;
  const commits = Math.min(
    maxCommits,
    wholeAtLeast(bufferBytes / (perCommitSlabs * slabBytes), 1),
  );
  const slabDepth = Math.min(
    maxSlabs,
    Math.max(
      MIN_SLABS,
      wholeAtLeast(bufferBytes / (commits * slabBytes), 0) -
        COMMIT_HEADROOM_SLABS,
    ),
  );

  return {
    bufferBytes,
    commits,
    overBudget:
      commits * (slabDepth + COMMIT_HEADROOM_SLABS) * slabBytes > bufferBytes,
    slabDepth,
  };
}

/** Total spendable buffer bytes for this device. */
function bufferBudget(signals: DeviceSignals, geometry: SlabGeometry): number {
  const spendable = signals.memoryBytes ?? UNKNOWN_MEMORY_BYTES;
  const share = spendable * (geometry.memoryShare ?? DEFAULT_SHARE);
  // A commit is the floor: the set being filled plus the one uploading.
  const commitBytes =
    (MIN_SLABS + COMMIT_HEADROOM_SLABS) * wholeAtLeast(geometry.slabBytes, 1);
  const floor =
    geometry.floorBytes ?? Math.max(ABSOLUTE_FLOOR_BYTES, commitBytes);
  // The owner's ceiling wins over the floor: a ceiling below one commit is a
  // configuration conflict, and `overBudget` is how it reads. Raising the cap
  // here would reserve more than the owner allowed and report nothing.
  const ceiling = geometry.ceilingBytes ?? DEFAULT_CEILING_BYTES;
  return Math.min(ceiling, Math.max(floor, share));
}

function wholeAtLeast(value: number, least: number): number {
  if (!Number.isFinite(value)) return least;
  return Math.max(least, Math.floor(value));
}
