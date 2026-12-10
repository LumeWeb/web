/**
 * Turns a set of files into destination commits, and reports what happened to
 * each one.
 *
 * A batch plans groups (Task 2's packing), runs one commit per group under the
 * permit pool, and classifies every item. The classification is the point: a
 * write that may have landed is never reported as a clean failure, and a file
 * whose acknowledgement arrived is never reported as retryable.
 *
 * The package talks to a session, not to the Sia SDK: `uploadPacked`,
 * `updateObjectMetadata` and `pinObject` are all it needs, so a test double or
 * a future worker proxy can stand in for the WASM module.
 */
import {
  DATA_SHARDS,
  DEFAULT_GROUP_BYTES,
  OPTIMAL_DATA_BYTES,
  PARITY_SHARDS,
  SLAB_BYTES,
  TOTAL_SHARDS,
} from "./geometry.ts";
import {
  type GroupableItem,
  planUploadGroups,
  type UploadGroup,
} from "./groups.ts";
import { createWritePool } from "./pool.ts";
import {
  checkSourceSize,
  countedSource,
  type CountedSource,
} from "./source.ts";

/** What one commit reports while its shards land. */
export interface GroupProgress {
  /**
   * Bytes the items that can still be written hold after encoding. An item
   * that settles drops out, so this can shrink between events.
   */
  readonly encodedBytesTotal: number;
  /**
   * Shard bytes acknowledged so far, capped at `encodedBytesTotal`. The cap
   * only applies once a settled item has taken bytes out of the total.
   */
  readonly encodedBytesUploaded: number;
  /** Ids of the group's items that have no outcome yet. */
  readonly items: readonly string[];
  /** Slabs the remaining items encode to. */
  readonly slabs: number;
  /** Slabs whose every shard has been acknowledged, capped at `slabs`. */
  readonly slabsSent: number;
}

export type ItemOutcome =
  | {
      readonly acknowledgedObjectIds: readonly string[];
      readonly cause?: unknown;
      readonly committed: true;
      readonly error: string;
      readonly ok: false;
    }
  | { readonly cancelled: true; readonly ok: false }
  | {
      readonly cause?: unknown;
      readonly committed: false;
      readonly error: string;
      readonly ok: false;
      readonly retryable: boolean;
    }
  | { readonly objectId: string; readonly ok: true };

/** One destination commit while it is open. */
export interface PackedHandle<Object extends WriteObject> {
  add(data: ReadableStream<Uint8Array>): Promise<bigint | number>;
  cancel?(): void;
  finalize(): Promise<Object[]>;
  free?(): void;
}

/** One file to upload, and how to read it. */
export interface PooledItem {
  readonly id: string;
  readonly metadata?: (() => Promise<Uint8Array> | Uint8Array) | undefined;
  open(): ReadableStream<Uint8Array>;
  readonly signal?: AbortSignal | undefined;
  /** Bytes the source will produce. */
  readonly size: number;
}

export interface RunBatchOptions<Object extends WriteObject> {
  readonly commits: number;
  readonly groups?: { readonly maxBytes: number; readonly maxItems: number };
  /**
   * Decides whether an item whose `add` threw may be attempted again. The
   * package cannot tell a refusal that sent nothing from a transport failure
   * that already spent shards, because the port throws an untyped error.
   * Defaults to `true`: `add` registers no object, so a repeat is safe and
   * costs bandwidth rather than creating a second object.
   */
  readonly isRetryable?: (error: unknown) => boolean;
  /**
   * Called once per item, as its outcome is fixed. A caller that needs to know
   * whether a port still held the item's account at that moment reads its own
   * state here rather than after the batch, when later items have also run.
   */
  readonly onItemSettled?: (id: string) => void;
  readonly onProgress?: (progress: GroupProgress) => void;
  /**
   * Called once when a port refuses `onShardUploaded`, so the caller can stop
   * waiting for progress that will not arrive. Every item still uploads.
   */
  readonly onProgressUnavailable?: (error: unknown) => void;
  readonly session: WriteSession<Object>;
  readonly signal?: AbortSignal | undefined;
  readonly slabDepth: number;
}

export interface ShardReport {
  readonly shardIndex: number;
  readonly shardSize: number;
  readonly slabIndex: number;
}

/** One object a commit produced, as the session hands it back. */
export interface WriteObject {
  free?(): void;
  id(): string;
  updateMetadata(metadata: Uint8Array): void;
}

/** What a commit needs from whoever owns the account. */
export interface WriteSession<Object extends WriteObject> {
  pinObject(object: Object): Promise<void>;
  updateObjectMetadata(object: Object): Promise<void>;
  uploadPacked(options?: {
    dataShards?: number;
    maxBufferedSlabs?: number;
    onShardUploaded?: (shard: ShardReport) => void;
    parityShards?: number;
  }): PackedHandle<Object>;
}

export const DEFAULT_MAX_ITEMS = 10_000;
const CANCELLED: ItemOutcome = { cancelled: true, ok: false };

/**
 * Uploads every item, one commit per group, and returns one outcome per item in
 * input order.
 *
 * Throws for an argument that makes every outcome meaningless: a commit count,
 * buffer depth or group limit that is not a positive safe integer. A session
 * that throws after a commit accepted bytes leaves that item's ids unknowable,
 * so the batch releases everything it holds and rethrows rather than report a
 * cancellation or a retryable failure for a write that may have landed.
 */
export async function runUploadBatch<Object extends WriteObject>(
  items: readonly PooledItem[],
  options: RunBatchOptions<Object>,
): Promise<ItemOutcome[]> {
  const commits = positive(options.commits, "commits");
  const slabDepth = positive(options.slabDepth, "slabDepth");
  const limits = {
    maxBytes: positive(
      options.groups?.maxBytes ?? DEFAULT_GROUP_BYTES,
      "maxBytes",
    ),
    maxItems: positive(
      options.groups?.maxItems ?? DEFAULT_MAX_ITEMS,
      "maxItems",
    ),
  };

  const results: (ItemOutcome | undefined)[] = Array.from({
    length: items.length,
  });
  const settle = (index: number, outcome: ItemOutcome): void => {
    if (results[index] !== undefined) return;
    results[index] = outcome;
    try {
      options.onItemSettled?.(items[index]!.id);
    } catch {
      // Reporting cannot change whether a remote write committed.
    }
  };
  const eligible: { index: number; item: PooledItem }[] = [];
  items.forEach((item, index) => {
    // An empty file produces no slab, and indexd refuses an object with none,
    // so it is refused before a group forms rather than after a commit is spent.
    if (item.size === 0) {
      settle(index, {
        committed: false,
        error: "Empty files cannot be pinned to Sia",
        ok: false,
        retryable: false,
      });
      return;
    }
    // Planning reads every size, so one unusable size would reject the whole
    // batch. The item fails on its own and the rest still upload.
    if (!Number.isSafeInteger(item.size) || item.size < 0) {
      settle(index, {
        committed: false,
        error: `Item size is unusable for ${item.id}`,
        ok: false,
        retryable: false,
      });
      return;
    }
    eligible.push({ index, item });
  });
  // planUploadGroups keys on the id it is given, so each slot gets a key of its
  // own. Caller ids may repeat, and a shared key would let a group claim
  // another slot's bytes, which breaks the byte cap the caller set.
  const slotsByPlannerId = new Map<string, number>();
  const groupable = eligible.map(({ index, item }): GroupableItem => {
    const plannerId = `slot:${index}`;
    slotsByPlannerId.set(plannerId, index);
    return { id: plannerId, size: item.size };
  });
  const claim = (plannerId: string): number => {
    const index = slotsByPlannerId.get(plannerId);
    if (index === undefined)
      throw new Error(
        `A group names a slot the batch does not hold: ${plannerId}`,
      );
    slotsByPlannerId.delete(plannerId);
    return index;
  };

  const planned = planUploadGroups(groupable, limits);
  const pool = createWritePool(() => commits);
  // A pin is one indexd call and holds no slab buffer, so the permit that
  // bounds commit memory must not bound it. Four in flight keeps a group's
  // pins from queueing one behind another without turning a large group into
  // an unbounded burst; every pin in the batch shares the bound.
  const pinPool = createWritePool(() => 4);
  const pinWork: Promise<void>[] = [];
  const cleanupWork: (() => void)[] = [];
  // A shard callback is a function, and a port that proxies the SDK across a
  // worker boundary cannot carry one. The first refusal turns progress off for
  // the rest of the batch instead of failing every item.
  let shardProgress = options.onProgress !== undefined;
  let progressRefused = false;

  const runGroup = async (group: UploadGroup): Promise<void> => {
    const slots = group.items.map((member) => {
      const index = claim(member.id);
      return { index, item: items[index]! };
    });
    const indexes = slots.map((slot) => slot.index);
    const retryableFor = (error: unknown): boolean => {
      if (!options.isRetryable) return true;
      try {
        return options.isRetryable(error);
      } catch {
        // A predicate that throws is a caller bug; the default keeps the
        // failed item retryable rather than turning it into a second failure.
        return true;
      }
    };
    const fail = (index: number, error: unknown): void =>
      settle(index, {
        cause: error,
        committed: false,
        error: message(error),
        ok: false,
        retryable: true,
      });
    const failAdd = (index: number, error: unknown): void =>
      settle(index, {
        cause: error,
        committed: false,
        error: message(error),
        ok: false,
        retryable: retryableFor(error),
      });

    const live = slots.filter((slot) => {
      if (!slot.item.signal?.aborted) return true;
      settle(slot.index, CANCELLED);
      return false;
    });

    const emit = (encodedBytesUploaded: number, slabsSent: number): void => {
      if (!shardProgress) return;
      // Only items still part of the commit count toward the bar: a cancelled
      // or failed item must not leave the total above what can ever be written.
      const pending = live.filter((slot) => results[slot.index] === undefined);
      const bytes = pending.reduce((sum, slot) => sum + slot.item.size, 0);
      const total = encodedTotal(bytes);
      const slabs = Math.max(1, Math.ceil(bytes / OPTIMAL_DATA_BYTES));
      try {
        options.onProgress?.({
          encodedBytesTotal: total,
          encodedBytesUploaded: Math.min(encodedBytesUploaded, total),
          items: pending.map((slot) => slot.item.id),
          slabs,
          slabsSent: Math.min(slabsSent, slabs),
        });
      } catch {
        // Reporting cannot change whether a remote write committed, so a
        // throwing listener must not fail the item it was describing.
      }
    };

    // A commit owns every byte handed to it, so a group holding a partial item
    // cannot commit the rest: refuse the group before finalize instead of
    // finalizing a count that no longer matches what was added.
    const refuse = (
      index: number,
      error: unknown,
      retryable: boolean,
    ): void => {
      settle(index, {
        cause: error,
        committed: false,
        error: message(error),
        ok: false,
        retryable,
      });
      for (const other of live)
        if (results[other.index] === undefined) fail(other.index, error);
    };
    if (live.length === 0) return;
    if (options.signal?.aborted) {
      for (const slot of live) settle(slot.index, CANCELLED);
      return;
    }

    let handle: PackedHandle<Object> | undefined;
    let open = true;
    // finalize consumes the handle; calling free on it afterwards panics the
    // WASM module instead of returning an error.
    let consumed = false;
    const accepted: {
      bytes?: Uint8Array | undefined;
      slot: (typeof live)[number];
      source: CountedSource;
    }[] = [];
    const objects: Object[] = [];
    const seen = new Set<string>();
    const slabShards = new Map<number, number>();
    let uploaded = 0;
    let slabsSent = 0;
    const onAbort = (): void => {
      if (open) handle?.cancel?.();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let scheduled = false;
    const release = (): void => {
      open = false;
      options.signal?.removeEventListener("abort", onAbort);
      const broken: string[] = [];
      for (const object of objects) {
        try {
          object.free?.();
        } catch (error) {
          broken.push(`${object.id()}: ${message(error)}`);
        }
      }
      if (!consumed)
        try {
          handle?.free?.();
        } catch (error) {
          broken.push(message(error));
        }
      if (broken.length === 0) return;
      const error = `Cleanup failed: ${broken.join(", ")}`;
      for (const index of indexes) {
        const outcome = results[index];
        // A file that reported success now carries an object nobody released.
        // Downgrading it to a committed failure keeps a leak from reading as
        // a clean upload.
        if (outcome?.ok)
          results[index] = {
            acknowledgedObjectIds: [outcome.objectId],
            committed: true,
            error,
            ok: false,
          };
      }
    };

    try {
      const reportShard = (shard: ShardReport): void => {
        const key = `${shard.slabIndex}:${shard.shardIndex}`;
        // A host retry reports the same shard again; counting it twice would
        // push the bar past the real total.
        if (seen.has(key)) return;
        seen.add(key);
        uploaded += shard.shardSize;
        const shards = (slabShards.get(shard.slabIndex) ?? 0) + 1;
        slabShards.set(shard.slabIndex, shards);
        if (shards === TOTAL_SHARDS) slabsSent++;
        emit(uploaded, slabsSent);
      };
      const openHandle = (): PackedHandle<Object> => {
        try {
          return options.session.uploadPacked({
            dataShards: DATA_SHARDS,
            maxBufferedSlabs: slabDepth,
            ...(shardProgress ? { onShardUploaded: reportShard } : {}),
            parityShards: PARITY_SHARDS,
          });
        } catch (error) {
          if (!shardProgress) throw error;
          shardProgress = false;
          // An open that fails twice was never refused for its callback, so
          // the second throw leaves without the progress signal: blaming
          // progress would name the wrong failure.
          const retried = options.session.uploadPacked({
            dataShards: DATA_SHARDS,
            maxBufferedSlabs: slabDepth,
            parityShards: PARITY_SHARDS,
          });
          if (!progressRefused) {
            progressRefused = true;
            try {
              options.onProgressUnavailable?.(error);
            } catch {
              // Reporting cannot change whether the upload can proceed.
            }
          }
          return retried;
        }
      };
      handle = openHandle();
      emit(0, 0);

      for (const slot of live) {
        if (options.signal?.aborted) {
          settle(slot.index, CANCELLED);
          continue;
        }
        // A file withdrawn while an earlier item was uploading must not be
        // read into the commit: nothing of it was written, so it stays
        // cancelled rather than committed without a pin.
        if (slot.item.signal?.aborted) {
          settle(slot.index, CANCELLED);
          continue;
        }
        const { item } = slot;
        try {
          checkSourceSize(item.id, item.size);
        } catch (error) {
          // The size was usable at planning time, so it changed underneath the
          // batch; fail this item instead of the whole group.
          settle(slot.index, {
            cause: error,
            committed: false,
            error: message(error),
            ok: false,
            retryable: false,
          });
          continue;
        }
        // Read the metadata before the write. A getter that throws then spends
        // no commit, and the bytes the pin carries do not depend on the object.
        let bytes: Uint8Array | undefined;
        if (item.metadata) {
          try {
            // Copy: a getter that reuses one buffer across items would
            // otherwise make every item carry the last file's bytes.
            bytes = new Uint8Array(await item.metadata());
          } catch (error) {
            settle(slot.index, {
              cause: error,
              committed: false,
              error: message(error),
              ok: false,
              retryable: false,
            });
            continue;
          }
        }
        let source: CountedSource;
        try {
          source = countedSource(item.open());
        } catch (error) {
          fail(slot.index, error);
          continue;
        }
        try {
          const written = await handle.add(source.stream);
          const produced = BigInt(source.produced());
          // Both counts are checked: the accepted figure proves the port took
          // the stream, the produced figure proves the stream held the file the
          // caller planned against.
          const mismatch =
            BigInt(written) !== produced
              ? `Sia accepted ${String(written)} bytes of ${produced}`
              : produced !== BigInt(item.size)
                ? `Sia accepted ${String(produced)} bytes for an item declared as ${item.size}`
                : undefined;
          if (mismatch !== undefined) {
            // The add completed, so its bytes will be committed whether this
            // item is reported or not. Refusing the group is the only way to
            // avoid finalizing an object no item owns.
            refuse(slot.index, new Error(mismatch), true);
            return;
          }
          accepted.push({ bytes, slot, source });
        } catch (error) {
          // A refused add may never have read the stream, and the port does not
          // release it on failure, so release what the item opened here.
          try {
            await source.stream.cancel();
          } catch {
            // A stream the port still holds cannot be cancelled from outside.
          }
          // A failed add registers no object (the SDK keeps its partial slab as
          // padding), so the rest of the group can still commit.
          failAdd(slot.index, error);
        }
      }

      if (accepted.length === 0) return;
      if (options.signal?.aborted) {
        // The abort cancelled the handle, so finalizing it would reject after
        // the port dropped what it staged: nothing it read was committed and
        // the items stay retryable rather than being reported committed.
        for (const { slot } of accepted) settle(slot.index, CANCELLED);
        return;
      }
      open = false;
      // Mark the handle consumed before the call: a finalize that throws can
      // still have taken ownership of it, and freeing a consumed handle panics
      // the WASM module.
      consumed = true;
      const finalized = await handle.finalize();
      objects.push(...finalized);
      if (finalized.length !== accepted.length) {
        // The counts disagree, so the SDK's order says nothing about which item
        // owns which object. Report the commit without inventing ownership.
        for (const { slot } of accepted)
          settle(slot.index, {
            acknowledgedObjectIds: [],
            committed: true,
            error: `Sia returned ${finalized.length} objects for ${accepted.length} items`,
            ok: false,
          });
        return;
      }

      // Take the pins off the commit permit: the group's bytes are already
      // staged, so the permit can go to the next commit while these settle.
      // Each pin reports only its own item, so one refusal does not mark the
      // group.
      for (const [position, entry] of accepted.entries()) {
        const object = finalized[position]!;
        const objectId = object.id();
        // A file withdrawn, or a batch stopped, before its pin started is
        // committed but unpinned: pinning it would act for someone who already
        // stopped the upload. Only a file whose bytes were added reaches here;
        // one withdrawn before its own add was settled as cancelled in the add
        // loop.
        if (entry.slot.item.signal?.aborted || options.signal?.aborted) {
          settle(entry.slot.index, {
            acknowledgedObjectIds: [objectId],
            committed: true,
            error: "Upload cancelled before the object pin started",
            ok: false,
          });
          continue;
        }
        scheduled = true;
        pinWork.push(
          pinPool(async () => {
            // The item may have been withdrawn, or the batch stopped, while
            // this pin waited for a permit; pinning it would act for someone
            // who stopped the upload.
            if (entry.slot.item.signal?.aborted || options.signal?.aborted) {
              settle(entry.slot.index, {
                acknowledgedObjectIds: [objectId],
                committed: true,
                error: "Upload cancelled before the object pin started",
                ok: false,
              });
              return;
            }
            try {
              if (entry.bytes !== undefined) {
                object.updateMetadata(entry.bytes);
                await options.session.updateObjectMetadata(object);
              }
              await options.session.pinObject(object);
              settle(entry.slot.index, { objectId, ok: true });
            } catch (error) {
              // The object exists whatever the pin said, so this item is
              // committed and must not be retried as though nothing was
              // written.
              settle(entry.slot.index, {
                acknowledgedObjectIds: [objectId],
                cause: error,
                committed: true,
                error: message(error),
                ok: false,
              });
            }
          }),
        );
      }
    } catch (error) {
      const ids = objects.map((object) => object.id());
      for (const { slot } of accepted)
        settle(slot.index, {
          acknowledgedObjectIds: ids,
          cause: error,
          committed: true,
          error: message(error),
          ok: false,
        });
      // A group that failed before a commit held anything leaves its remaining
      // items untouched by the destination, so retrying them is safe.
      for (const slot of live) fail(slot.index, error);
    } finally {
      // A group with pins in flight must not free the objects they are
      // updating, so its cleanup waits for them.
      if (scheduled) cleanupWork.push(release);
      else release();
    }
  };

  const groups = planned.map((group) => pool(() => runGroup(group)));
  const settled = await Promise.allSettled(groups);
  // Every group has scheduled its pins by now, including one that rejected, so
  // the objects those pins update stay alive until they return.
  await Promise.allSettled(pinWork);
  for (const cleanup of cleanupWork) cleanup();
  const failed = settled.find((entry) => entry.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  return results.map((outcome) => outcome ?? CANCELLED);
}

/** Bytes one group occupies after encoding: whole slabs, padded. */
function encodedTotal(bytes: number): number {
  const slabs = Math.max(1, Math.ceil(bytes / OPTIMAL_DATA_BYTES));
  return slabs * SLAB_BYTES;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer, received ${value}`);
  return value;
}
