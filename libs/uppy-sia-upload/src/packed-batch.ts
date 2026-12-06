/** Maps a Uppy batch onto the upload pool and classifies each item's outcome. */
import {
  DEFAULT_MAX_ITEMS,
  type GroupProgress,
  type ItemOutcome,
  type PooledItem,
  readDeviceSignals,
  runUploadBatch,
  SLAB_BYTES,
  writeBudget,
} from "@lumeweb/sia-upload-pool";
import {
  SiaUploadCancelledError,
  type SiaUploadResult,
  SiaUploadUncertainError,
} from "./errors.ts";
import type { SiaWriteOptions, UploadAccess } from "./sia-upload.ts";

export interface PackedBatchFile {
  readonly file: File;
  readonly isCurrent: () => boolean;
  readonly metadata?: SiaWriteOptions["metadata"];
  readonly onProgress?: SiaWriteOptions["onProgress"];
  /**
   * `"encoded"` reports the commit's encoded bytes, which is what a single
   * upload reports. `"source"` maps the commit's fraction onto `File.size`,
   * because Uppy weights a queued file by the size its user saw.
   */
  readonly scale?: "encoded" | "source";
  readonly signal: AbortSignal;
}

export interface PackedBatchOptions {
  readonly commits?: number;
  readonly groupBytes?: number;
  readonly slabDepth?: number;
}

export type PackedBatchOutcome =
  | {
      readonly error: unknown;
      /**
       * The object exists, but its pin settled after the account changed. The
       * caller must reconcile it, and an app that shows errors should not
       * treat it like a write that failed.
       */
      readonly landed?: true;
    }
  | { readonly result: SiaUploadResult };

/** One object a packed commit hands back for pinning. */

export async function uploadPackedBatch(
  access: UploadAccess,
  files: readonly PackedBatchFile[],
  overrides: PackedBatchOptions = {},
): Promise<PackedBatchOutcome[]> {
  if (files.length === 0) return [];
  const sessionId = access.getSnapshot().activeSessionId;
  if (!sessionId) throw new Error("A Sia account is required to upload");

  const outcomes: (PackedBatchOutcome | undefined)[] = Array.from({
    length: files.length,
  });
  const admitted: { entry: PackedBatchFile; index: number }[] = [];
  for (const [index, entry] of files.entries()) {
    if (entry.file.size === 0) {
      outcomes[index] = {
        error: new RangeError("Empty files cannot be pinned to Sia"),
      };
      continue;
    }
    admitted.push({ entry, index });
  }
  if (admitted.length === 0) return files.map((_, index) => outcomes[index]!);

  const budget = writeBudget(readDeviceSignals(), { slabBytes: SLAB_BYTES });
  // The pool reports a commit's shards to every item it still holds, including
  // files it has not reached. A file only advances once its own bytes are being
  // read, so track the ones it opened.
  const started = new Set<string>();
  const items: PooledItem[] = admitted.map(({ entry, index }) => ({
    id: String(index),
    open: () => {
      started.add(String(index));
      return entry.file.stream();
    },
    signal: entry.signal,
    size: entry.file.size,
    ...(entry.metadata ? { metadata: () => entry.metadata!(entry.file) } : {}),
  }));

  const reportGroup = (group: GroupProgress): void => {
    // The plugin has never reported a zero-progress event; Uppy draws the bar
    // from the file's own totals until a shard lands.
    if (group.encodedBytesUploaded === 0) return;
    const fraction =
      group.encodedBytesTotal > 0
        ? group.encodedBytesUploaded / group.encodedBytesTotal
        : 0;
    for (const id of group.items) {
      if (!started.has(id)) continue;
      const entry = files[Number(id)];
      if (!entry?.onProgress) continue;
      if (entry.signal.aborted || !entry.isCurrent()) continue;
      const progress =
        entry.scale === "encoded"
          ? {
              bytesTotal: group.encodedBytesTotal,
              bytesUploaded: group.encodedBytesUploaded,
            }
          : {
              bytesTotal: entry.file.size,
              bytesUploaded: entry.file.size * fraction,
            };
      try {
        entry.onProgress(progress);
      } catch {
        // A progress callback cannot change the outcome of a remote write.
      }
    }
  };

  return access.withSession(async (sdk) => {
    if (access.getSnapshot().activeSessionId !== sessionId)
      throw new Error("The Sia account changed before the write started");
    const batch = new AbortController();
    const abortIfAllStopped = (): void => {
      if (
        !admitted.every(
          ({ entry }) => entry.signal.aborted || !entry.isCurrent(),
        )
      )
        return;
      batch.abort();
    };
    for (const { entry } of admitted)
      entry.signal.addEventListener("abort", abortIfAllStopped);
    // The pool cannot see the account, so a session change has to reach it as
    // an abort. An item whose pin already started still reports committed.
    const unsubscribe =
      access.subscribe?.(() => {
        if (access.getSnapshot().activeSessionId !== sessionId) batch.abort();
      }) ?? (() => undefined);
    // An item that settles while the captured account is still active landed
    // under that account. One that settles later may have pinned after the
    // switch, which is the case a caller has to reconcile rather than retry.
    const settledInSession = new Set<number>();
    try {
      const results = await runUploadBatch(items, {
        commits: overrides.commits ?? budget.commits,
        ...(overrides.groupBytes !== undefined
          ? {
              groups: {
                maxBytes: overrides.groupBytes,
                maxItems: DEFAULT_MAX_ITEMS,
              },
            }
          : {}),
        onItemSettled: (id) => {
          if (access.getSnapshot().activeSessionId === sessionId)
            settledInSession.add(Number(id));
        },
        onProgress: reportGroup,
        session: sdk,
        signal: batch.signal,
        slabDepth: overrides.slabDepth ?? budget.slabDepth,
      });
      for (const [position, outcome] of results.entries()) {
        const index = Number(items[position]!.id);
        outcomes[index] =
          outcome.ok && !settledInSession.has(index)
            ? {
                error: new SiaUploadUncertainError(outcome.objectId),
                landed: true,
              }
            : toOutcome(outcome);
      }
    } finally {
      unsubscribe();
      for (const { entry } of admitted)
        entry.signal.removeEventListener("abort", abortIfAllStopped);
    }
    return files.map((_, index) => outcomes[index]!);
  });
}

function toOutcome(outcome: ItemOutcome): PackedBatchOutcome {
  if (outcome.ok) return { result: { objectId: outcome.objectId } };
  if ("cancelled" in outcome) return { error: new SiaUploadCancelledError() };
  if (outcome.committed)
    return {
      error: new SiaUploadUncertainError(outcome.acknowledgedObjectIds[0], {
        cause: outcome.cause,
      }),
    };
  const cause = outcome.cause;
  // A withdrawn file reaches the pool as an aborted read, which the plugin has
  // always reported as a cancellation rather than a transport failure.
  if (cause instanceof Error && cause.name === "AbortError")
    return { error: new SiaUploadCancelledError() };
  // The pool carries the thrown error as a cause because its message alone
  // loses the SDK's failure code.
  return { error: cause instanceof Error ? cause : new Error(outcome.error) };
}
