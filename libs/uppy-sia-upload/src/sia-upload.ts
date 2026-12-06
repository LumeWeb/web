/** Uploads and pins a file through an app-owned account borrow without owning the SDK. */
import type { SiaAccess } from "@lumeweb/sia-app-access";
import type { SiaSession } from "@lumeweb/sia-app-access/sia";
import {
  SiaUploadCancelledError,
  type SiaUploadProgress,
  type SiaUploadResult,
} from "./errors.ts";
import { uploadPackedBatch } from "./packed-batch.ts";

export {
  SiaUploadCancelledError,
  type SiaUploadProgress,
  type SiaUploadResult,
  SiaUploadUncertainError,
} from "./errors.ts";

export interface SiaWriteOptions {
  readonly metadata?: (file: File) => Promise<Uint8Array> | Uint8Array;
  readonly onProgress?: (progress: SiaUploadProgress) => void;
  readonly signal?: AbortSignal;
}

export type UploadAccess = Pick<
  SiaAccess<SiaSession>,
  "getSnapshot" | "withSession"
> & {
  /** Absent on a fixture that never changes account mid-batch. */
  readonly subscribe?: (listener: () => void) => () => void;
};

/**
 * Uploads one file and pins it.
 *
 * This is a one-file batch through the same path the plugin uses, so a single
 * upload and a queue obey the same buffering and pin rules.
 */
export async function uploadToSia(
  access: UploadAccess,
  file: File,
  options: SiaWriteOptions = {},
): Promise<SiaUploadResult> {
  if (!access.getSnapshot().activeSessionId)
    throw new Error("A Sia account is required to upload");
  // indexd rejects objects with no slabs, which an empty stream cannot produce.
  if (file.size === 0)
    throw new RangeError("Empty files cannot be pinned to Sia");
  if (options.signal?.aborted) throw new SiaUploadCancelledError();

  const [outcome] = await uploadPackedBatch(access, [
    {
      file,
      isCurrent: () => true,
      scale: "encoded",
      signal: options.signal ?? new AbortController().signal,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    },
  ]);
  if (!outcome) throw new SiaUploadCancelledError();
  if ("error" in outcome) throw outcome.error;
  return outcome.result;
}
