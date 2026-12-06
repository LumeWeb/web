import { collectPayload } from "./streaming-source.js";
import type { FinishedPayload, PayloadSpool } from "../sdk/payload-store.js";
/** Bounded direct packed simulation; handles carry session authority, never native crypto state. */
import { collectPackedSource } from "./packed-collect.js";
import { snapshotApplicationMetadata } from "./application-metadata.js";
import {
  type MockAccount,
  type MockObjectEventSummary,
  type MockObjectsCursor,
  type MockObjectState,
  type MockObjectView,
  objectView,
  objectEventSummaries as pageObjectEvents,
} from "./object-events.js";
import type { RequestReceipt } from "./controls.js";
import type { ActorRef, BrowserAccess } from "./types.js";

declare const packedOwnership: unique symbol;
export interface PackedAppKey {
  readonly [packedOwnership]: "packed-key";
  /** The mock derives this from the run credential; it carries no real key material. */
  publicKey(): string;
}
export interface PackedBackend {
  account(): MockAccount;
  afterCommit(receipt: RequestReceipt): void;
  authorize(): void;
  before(
    operation: "delete" | "metadata" | "packed-add" | "packed-finalize" | "pin",
    signal: AbortSignal,
    id?: string,
  ): Promise<RequestReceipt>;
  cleanupError(error: unknown): void;
  collect<T>(
    signal: AbortSignal,
    work: (checkpoint: (bytes: number) => Promise<void> | void) => Promise<T>,
  ): Promise<T>;
  deleteObject(id: string): Promise<void>;
  metadata(id: string, bytes: Uint8Array): void;
  objectState(id: string): MockObjectState | undefined;
  objectStates(): readonly MockObjectState[];
  pin(id: string, signal: AbortSignal): Promise<void>;
  publicKey(): string;
  register(close: () => Promise<void>): () => void;
  reserve(): Reservation;
  signal: AbortSignal;
  track<T>(work: () => Promise<T>): Promise<T>;
}
export interface PackedObject {
  [Symbol.dispose](): void;
  createdAt(): Date;
  encodedSize(): number;
  free(): void;
  id(): string;
  metadata(): Uint8Array;
  readonly [packedOwnership]: "packed-object";
  /** Validates ownership only; no sealed record or cryptographic proof is produced. */
  seal(key: PackedAppKey): void;
  size(): number;
  slabs(): PackedSlab[];
  updatedAt(): Date;
  updateMetadata(metadata: Uint8Array): void;
}

/**
 * What a packed object reports. `dataShards` and `parityShards` are the
 * geometry the object was written with; the mock derives slabs and encoded
 * size from them instead of storing a native layout.
 */
export interface PackedObjectState {
  readonly createdAt: Date;
  readonly dataShards: number;
  readonly id: string;
  metadata: Uint8Array;
  readonly parityShards: number;
  readonly size: number;
  readonly updatedAt: Date;
}

export interface PackedOptions {
  readonly dataShards?: number;
  readonly maxBufferedSlabs?: number;
  readonly onShardUploaded?: (progress: PackedShardProgress) => void;
  readonly parityShards?: number;
}
export interface PackedSdk<P extends "browser" | "node"> {
  account(): Promise<MockAccount>;
  appKey(): PackedAppKey;
  close(): Promise<void>;
  deleteObject(id: string): Promise<void>;
  object(id: string): Promise<MockObjectView>;
  objectEventSummaries(
    cursor: MockObjectsCursor | null | undefined,
    limit: number,
  ): Promise<MockObjectEventSummary[]>;
  pinObject(object: PackedObject): Promise<void>;
  updateObjectMetadata(object: PackedObject): Promise<void>;
  uploadPacked(options?: PackedOptions): PackedUpload<P>;
}
export interface PackedSdkOptions<P extends "browser" | "node"> {
  readonly access: BrowserAccess;
  readonly as: ActorRef;
  readonly maxBytes: number;
  readonly maxObjects: number;
  readonly platform: P;
}
/** One synthetic shard completion; no host transferred anything to produce it. */
export interface PackedShardProgress {
  readonly elapsedMs: number;
  readonly hostKey: string;
  readonly shardIndex: number;
  readonly shardSize: number;
  readonly slabIndex: number;
}
/** One slab of an object, shaped like the SDK's `Slab` without host sectors. */
export interface PackedSlab {
  encryptionKey: string;
  length: number;
  minShards: number;
  offset: number;
  sectors: { hostKey: string; root: string }[];
  version: number;
}

export interface PackedUpload<P extends "browser" | "node"> {
  [Symbol.dispose](): void;
  add(
    stream: ReadableStream<Uint8Array>,
  ): Promise<P extends "node" ? bigint : number>;
  cancel(): void;
  /** Mock-only: awaits the cleanup `free` starts. The real handle has no promise. */
  dispose(): Promise<void>;
  finalize(): Promise<PackedObject[]>;
  free(): void;
  length(): P extends "node" ? bigint : number;
  optimalDataSize(): P extends "node" ? bigint : number;
  remaining(): P extends "node" ? bigint : number;
  slabs(): P extends "node" ? bigint : number;
}
interface Reservation {
  admit?(limit: number): Promise<PayloadSpool>;
  discard?(token: FinishedPayload): Promise<void>;
  release(): void;
  stage(
    bytes: FinishedPayload | Uint8Array,
    signal: AbortSignal,
    onCommit?: (id: string) => void,
  ): Promise<string>;
}
/** Carries only original objects acknowledged before a later finalization failure. */
export class PackedFinalizeError extends Error {
  readonly objects: readonly PackedObject[];
  constructor(cause: unknown, objects: readonly PackedObject[]) {
    super("Packed finalization partially completed", { cause });
    this.name = "PackedFinalizeError";
    this.objects = Object.freeze([...objects]);
  }
}
const fail = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

export function createPackedSdk<P extends "browser" | "node">(
  options: PackedSdkOptions<P>,
  backend: PackedBackend,
): PackedSdk<P> {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, backend.signal]);
  const key = Object.freeze(
    Object.defineProperties(Object.create(null), {
      publicKey: { value: () => backend.publicKey() },
    }),
  ) as PackedAppKey;
  const objects = new WeakMap<PackedObject, PackedObjectState>();
  const uploads = new Set<PackedUpload<P>>();
  const pending = new Set<Promise<unknown>>();
  const errors: unknown[] = [];
  let closing: Promise<void> | undefined;
  function authorize() {
    signal.throwIfAborted();
    backend.authorize();
  }
  function owned(object: PackedObject) {
    authorize();
    const record = objects.get(object);
    if (!record) throw fail("foreign-handle", "Unknown packed object");
    return record;
  }
  const handle = packedObjectHandles(key, owned, (object, record) =>
    objects.set(object, record),
  );
  function track<T>(work: () => Promise<T>): Promise<T> {
    const result = Promise.resolve().then(() => backend.track(work));
    pending.add(result);
    void result.then(
      () => pending.delete(result),
      () => pending.delete(result),
    );
    return result;
  }
  async function effect<T>(
    operation: "delete" | "metadata" | "packed-add" | "packed-finalize" | "pin",
    callSignal: AbortSignal,
    work: (receipt: RequestReceipt) => Promise<T> | T,
    id?: string,
  ) {
    authorize();
    const receipt = await backend.before(operation, callSignal, id);
    try {
      callSignal.throwIfAborted();
      authorize();
      const result = await work(receipt);
      receipt.committed = true;
      if (operation === "pin" || operation === "delete")
        backend.afterCommit(receipt);
      receipt.status = "completed";
      return result;
    } catch (error) {
      receipt.status = callSignal.aborted ? "cancelled" : "failed";
      throw error;
    }
  }
  const sdk: PackedSdk<P> = {
    account() {
      return Promise.resolve().then(() => {
        authorize();
        return backend.account();
      });
    },
    appKey() {
      authorize();
      return key;
    },
    close() {
      if (closing) return closing;
      abort.abort();
      closing = (async () => {
        try {
          await Promise.allSettled(
            [...uploads].map((upload) => upload.dispose()),
          );
          await Promise.allSettled([...pending]);
          if (errors.length)
            throw new AggregateError(errors, "Packed source cleanup failed");
        } catch (error) {
          // Run cleanup must retain the failure even if the caller catches close before the run ends.
          backend.cleanupError(error);
          throw error;
        } finally {
          unregister();
        }
      })();
      return closing;
    },
    deleteObject(id: string) {
      return track(async () => {
        // A missing or deleted object must fail before a receipt exists, so a
        // retry cannot consume a mutationFaults hold or failure selector.
        const state = backend.objectState(id);
        if (!state || state.deleted)
          throw fail("not-found", "Object is missing");
        await effect("delete", signal, () => backend.deleteObject(id), id);
      });
    },
    object(id: string) {
      return Promise.resolve().then(() => {
        authorize();
        const state = backend.objectState(id);
        if (!state || state.deleted)
          throw fail("not-found", "Object is missing");
        return objectView(state);
      });
    },
    objectEventSummaries(cursor, limit) {
      return Promise.resolve().then(() => {
        authorize();
        return pageObjectEvents(backend.objectStates(), cursor, limit);
      });
    },
    pinObject(object) {
      return track(async () => {
        const record = owned(object);
        await effect(
          "pin",
          signal,
          () => backend.pin(record.id, signal),
          record.id,
        );
      });
    },
    updateObjectMetadata(object) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(owned(object).metadata);
      } catch (error) {
        return Promise.resolve().then(() => {
          throw error;
        });
      }
      return track(async () => {
        const record = owned(object);
        await effect(
          "metadata",
          signal,
          () => backend.metadata(record.id, bytes),
          record.id,
        );
      });
    },
    uploadPacked(configuration = {}) {
      authorize();
      if (
        Object.keys(configuration).some(
          (k) =>
            ![
              "dataShards",
              "maxBufferedSlabs",
              "onShardUploaded",
              "parityShards",
            ].includes(k),
        ) ||
        (configuration.onShardUploaded !== undefined &&
          typeof configuration.onShardUploaded !== "function") ||
        [
          configuration.dataShards,
          configuration.parityShards,
          configuration.maxBufferedSlabs,
        ].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 1))
      )
        throw fail("invalid-input", "Unsupported packed configuration");
      // A packed upload reports the shards its adds encode to. The mock stages
      // whole objects, so the figures are the SDK's defaults, not measurements.
      const dataShards = configuration.dataShards ?? 10;
      const parityShards = configuration.parityShards ?? 20;
      // UploadOptions::validate (sia_storage_wasm/v0.8.5) caps the total at
      // MAX_TOTAL_SHARDS = 256.
      if (dataShards + parityShards > 256)
        throw fail("invalid-input", "Unsupported packed configuration");
      const shardBytes = 4_194_304;
      const slabCapacity = dataShards * shardBytes;
      const packedNumber = (value: number) =>
        (options.platform === "node"
          ? BigInt(value)
          : value) as P extends "node" ? bigint : number;
      const reportShard = configuration.onShardUploaded;
      const reportShards = (length: number): void => {
        if (reportShard === undefined) return;
        // An empty add spawns no slab, so the SDK reports no shard for it.
        if (length === 0) return;
        const shardSize = shardBytes;
        // Slab indexes are absolute to the handle, so an add that stays inside
        // the current slab reports that slab again instead of opening a new one.
        // The position comes from `bytes`, so padding a failed add left behind
        // moves the next add's slab the way the SDK's padding does.
        const firstSlab = Math.floor((bytes - length) / slabCapacity);
        const lastSlab = Math.ceil(bytes / slabCapacity);
        for (let slab = firstSlab; slab < lastSlab; slab++) {
          for (
            let shardIndex = 0;
            shardIndex < dataShards + parityShards;
            shardIndex++
          ) {
            try {
              reportShard({
                elapsedMs: 0,
                hostKey: `ed25519:${shardIndex.toString(16).padStart(64, "0")}`,
                shardIndex,
                shardSize,
                slabIndex: slab,
              });
            } catch {
              // The WASM binding does not propagate a JavaScript callback's throw.
            }
          }
        }
      };
      const reservation = backend.reserve();
      const cancelled = new AbortController();
      const uploadSignal = AbortSignal.any([signal, cancelled.signal]);
      const inputs: (FinishedPayload | Uint8Array)[] = [];
      const failures: unknown[] = [];
      let bytes = 0;
      let busy = false;
      let ended = false;
      let freed = false;
      let current: Promise<unknown> | undefined;
      let disposal: Promise<void> | undefined;
      function available() {
        authorize();
        uploadSignal.throwIfAborted();
        if (busy) throw fail("busy", "Packed operation is in progress");
        if (ended) throw fail("closed", "Packed upload is finished");
      }
      function run<T>(work: () => Promise<T>): Promise<T> {
        try {
          available();
        } catch (error) {
          return Promise.resolve().then(() => {
            throw error;
          });
        }
        busy = true;
        const result = track(work);
        current = result;
        void result.then(
          () => {
            busy = false;
          },
          () => {
            busy = false;
          },
        );
        return result;
      }
      async function discardInputs() {
        const settled = await Promise.allSettled(
          inputs.map(
            (input) =>
              reservation.discard?.(input as FinishedPayload) ??
              Promise.resolve(),
          ),
        );
        inputs.length = 0;
        for (const result of settled)
          if (result.status === "rejected") {
            failures.push(result.reason as unknown);
            errors.push(result.reason as unknown);
          }
      }
      const upload: PackedUpload<P> = {
        add(stream) {
          return run(async () => {
            if (inputs.length >= options.maxObjects)
              throw fail("limit", "Packed object allowance exceeded");
            const cleanup = (failure: unknown) => {
              failures.push(failure);
              errors.push(failure);
            };
            let read = 0;
            let input: FinishedPayload | Uint8Array;
            try {
              input = await backend.collect(
                uploadSignal,
                async (checkpoint) => {
                  const track = (length: number) => {
                    read = length;
                    return checkpoint(length);
                  };
                  if (reservation.admit) {
                    const spool = await reservation.admit(
                      options.maxBytes - bytes,
                    );
                    return collectPayload(
                      () => stream,
                      spool,
                      uploadSignal,
                      track,
                      cleanup,
                    );
                  }
                  return collectPackedSource(
                    stream,
                    options.maxBytes - bytes,
                    uploadSignal,
                    cleanup,
                    track,
                  );
                },
              );
            } catch (error) {
              // The SDK keeps bytes read before a failure as padding in the
              // current slab and counts them in length() and remaining().
              bytes += read;
              throw error;
            }
            try {
              const added = await effect("packed-add", uploadSignal, () => {
                inputs.push(input);
                bytes += input.length;
                return (
                  options.platform === "node"
                    ? BigInt(input.length)
                    : input.length
                ) as P extends "node" ? bigint : number;
              });
              reportShards(input.length);
              return added;
            } catch (error) {
              try {
                await reservation.discard?.(input as FinishedPayload);
              } catch (cleanup) {
                failures.push(cleanup);
                errors.push(cleanup);
                // oxlint-disable-next-line preserve-caught-error -- Both original failures are retained in errors.
                throw new AggregateError(
                  [error, cleanup],
                  "Packed add and discard failed",
                  { cause: cleanup },
                );
              }
              throw error;
            }
          });
        },
        cancel() {
          cancelled.abort();
        },
        dispose() {
          if (disposal) return disposal;
          cancelled.abort();
          disposal = (async () => {
            await Promise.allSettled(current ? [current] : []);
            await discardInputs();
            ended = true;
            try {
              reservation.release();
            } catch (error) {
              failures.push(error);
              errors.push(error);
            }
            uploads.delete(upload);
            if (failures.length)
              throw new AggregateError(
                failures,
                "Packed source cleanup failed",
              );
          })();
          return disposal;
        },
        finalize() {
          return run(async () => {
            ended = true;
            const result: PackedObject[] = [];
            const completionErrors: unknown[] = [];
            try {
              if (!inputs.length)
                await effect("packed-finalize", uploadSignal, () => undefined);
              for (const input of inputs) {
                await effect(
                  "packed-finalize",
                  uploadSignal,
                  async (receipt) => {
                    const id = await reservation.stage(
                      input,
                      uploadSignal,
                      (id) => {
                        receipt.committed = true;
                        receipt.objectId = id;
                      },
                    );
                    const state = backend.objectState(id);
                    const now = new Date();
                    result.push(
                      handle({
                        createdAt: state?.createdAt ?? now,
                        dataShards,
                        id,
                        metadata: state?.metadata ?? new Uint8Array(),
                        parityShards,
                        size: state?.size ?? input.length,
                        updatedAt: state?.updatedAt ?? now,
                      }),
                    );
                  },
                );
              }
            } catch (error) {
              completionErrors.push(error);
            } finally {
              const beforeCleanup = failures.length;
              await discardInputs();
              try {
                reservation.release();
              } catch (error) {
                failures.push(error);
                errors.push(error);
              }
              completionErrors.push(...failures.slice(beforeCleanup));
              uploads.delete(upload);
            }
            if (completionErrors.length) {
              const cause =
                completionErrors.length === 1
                  ? completionErrors[0]
                  : new AggregateError(
                      completionErrors,
                      "Packed finalization and cleanup failed",
                    );
              if (result.length) throw new PackedFinalizeError(cause, result);
              throw cause;
            }
            return result;
          });
        },
        free() {
          if (freed || disposal) return;
          freed = true;
          cancelled.abort();
          ended = true;
          // Tracked so close() awaits the retirement and reports a discard that
          // failed; the handle stays listed until it settles for the same
          // reason.
          disposal = track(async () => {
            await discardInputs();
            try {
              reservation.release();
            } catch (error) {
              failures.push(error);
              errors.push(error);
            }
            uploads.delete(upload);
            if (failures.length > 0)
              throw new AggregateError(
                failures,
                "Packed source cleanup failed",
              );
          });
          // The rejection is kept in errors for close(); this handler only keeps
          // a free that nobody observes from becoming an unhandled rejection.
          void disposal.catch(() => undefined);
        },
        length() {
          return packedNumber(bytes);
        },
        optimalDataSize() {
          return packedNumber(slabCapacity);
        },
        remaining() {
          return packedNumber(slabCapacity - (bytes % slabCapacity));
        },
        slabs() {
          return packedNumber(Math.ceil(bytes / slabCapacity));
        },
        [Symbol.dispose]() {
          this.free();
        },
      };
      uploads.add(upload);
      return upload;
    },
  };
  const unregister = backend.register(() => sdk.close());
  return sdk;
}

/**
 * Builds the object handle callers hold between finalization and a later pin or
 * metadata write. Direct and connection sessions share it so handle ownership,
 * sealing and the metadata snapshot behave the same on both.
 */
export function packedObjectHandles(
  appKey: PackedAppKey,
  own: (object: PackedObject) => PackedObjectState,
  register: (object: PackedObject, state: PackedObjectState) => void,
): (initial: PackedObjectState) => PackedObject {
  return (initial) => {
    const state: PackedObjectState = {
      ...initial,
      metadata: new Uint8Array(initial.metadata),
    };
    const object = Object.freeze(
      Object.assign(Object.create(null), {
        createdAt: () => new Date(state.createdAt),
        encodedSize: () => objectEncodedSize(state),
        free() {
          /* The mock keeps no native handle to release. */
        },
        id: () => state.id,
        metadata: () => new Uint8Array(state.metadata),
        seal(this: PackedObject, selected: PackedAppKey) {
          if (this !== object)
            throw fail("foreign-handle", "Unknown packed object");
          own(object);
          if (selected !== appKey)
            throw fail("foreign-handle", "Unknown packed app key");
        },
        size: () => state.size,
        slabs: () => objectSlabs(state),
        [Symbol.dispose]() {
          /* The mock keeps no native handle to release. */
        },
        updatedAt: () => new Date(state.updatedAt),
        updateMetadata(this: PackedObject, metadata: Uint8Array) {
          if (this !== object)
            throw fail("foreign-handle", "Unknown packed object");
          own(object);
          state.metadata = snapshotApplicationMetadata(metadata);
        },
      }),
    ) as PackedObject;
    register(object, state);
    return object;
  };
}

/** Bytes in one sector, the SDK's default for packed uploads. */
const SHARD_BYTES = 4_194_304;

function objectEncodedSize(state: PackedObjectState): number {
  const optimal = state.dataShards * SHARD_BYTES;
  return (
    Math.ceil(state.size / optimal) *
    (state.dataShards + state.parityShards) *
    SHARD_BYTES
  );
}

function objectSlabs(state: PackedObjectState): PackedSlab[] {
  const optimal = state.dataShards * SHARD_BYTES;
  const count = Math.ceil(state.size / optimal);
  return Array.from({ length: count }, (_, index) => ({
    encryptionKey: "",
    length: Math.min(optimal, state.size - index * optimal),
    minShards: state.dataShards,
    offset: index * optimal,
    // The mock has no hosts, so a slab names no sectors.
    sectors: [],
    version: 0,
  }));
}


