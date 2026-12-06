/** Direct SDK 0.2 upload calls use an owned application port without native encryption or host traffic. */
import { boundedByteView } from "./byte-view.js";
import { bytesFixture } from "./files.js";
import { ownReaderLifetime } from "./reader-lifetime.js";
import type {
  ActorRef,
  ApplicationObject,
  ApplicationPort,
  BrowserAccess,
} from "./types.js";

const fail = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

export interface UploadSdk {
  appKey(): { free(): void; publicKey(): string };
  close(): Promise<void>;
  pinObject(object: MockPinnedObject): Promise<void>;
  upload(
    object: MockPinnedObject,
    source: ReadableStream<Uint8Array>,
    options?: MockUploadOptions,
  ): Promise<MockPinnedObject>;
}
export interface UploadSdkOptions {
  readonly access: BrowserAccess;
  readonly as: ActorRef;
  /** Maximum bytes collected from one source before staging it. */
  readonly maxBytes: number;
}

/** Mirrors SDK shard reports without requiring the optional native package in mock consumers. */
interface MockShardProgress {
  elapsedMs: number;
  hostKey: string;
  shardIndex: number;
  shardSize: number;
  slabIndex: number;
}

interface MockUploadOptions {
  dataShards?: number;
  onShardUploaded?: (progress: MockShardProgress) => void;
  parityShards?: number;
}

/** A test handle; `free` invalidates this reference but cannot undo a staged upload. */
export class MockPinnedObject {
  private alive = true;
  private readonly identifier: string;
  private value = new Uint8Array();

  constructor(id = crypto.randomUUID().replaceAll("-", "").padEnd(64, "0")) {
    this.identifier = id;
  }
  free(): void {
    this.alive = false;
  }
  id(): string {
    this.check();
    return this.identifier;
  }
  metadata(): Uint8Array {
    this.check();
    return this.value.slice();
  }
  updateMetadata(bytes: Uint8Array): void {
    this.check();
    this.value = new Uint8Array(boundedByteView(bytes, 1024));
  }
  private check(): void {
    if (!this.alive) throw fail("closed", "Object handle has been freed");
  }
}

const uploadedHandles = new WeakSet<MockPinnedObject>();

/** Reuses the run's writer so SDK-shaped calls share its upload and pin fault controls. */
export function createUploadSdk(
  writer: ApplicationPort,
  maxBytes: number,
  publicKey: string,
  register: (close: () => Promise<void>) => () => void,
  reportCleanup: (error: Error) => void,
): UploadSdk {
  const abort = new AbortController();
  const originals = new WeakMap<MockPinnedObject, ApplicationObject>();
  const pending = new Set<Promise<unknown>>();
  const cleanupFailures: Error[] = [];
  let closing: Promise<void> | undefined;
  function open() {
    if (abort.signal.aborted) throw fail("closed", "Upload SDK has closed");
  }
  function track<T>(work: () => Promise<T>): Promise<T> {
    const call = Promise.resolve().then(work);
    pending.add(call);
    void call.then(
      () => pending.delete(call),
      () => pending.delete(call),
    );
    return call;
  }
  const sdk: UploadSdk = {
    appKey() {
      open();
      let freed = false;
      return {
        free() {
          freed = true;
        },
        publicKey() {
          if (freed) throw fail("closed", "App key has been freed");
          return publicKey;
        },
      };
    },
    close() {
      if (closing) return closing;
      abort.abort();
      closing = (async () => {
        try {
          await Promise.allSettled([...pending]);
          const results = await Promise.allSettled([writer.close()]);
          const failures = [
            ...cleanupFailures,
            ...results.flatMap((result) =>
              result.status === "rejected" ? [result.reason as unknown] : [],
            ),
          ];
          if (failures.length) {
            const failure = new AggregateError(
              failures,
              "Upload SDK cleanup failed",
            );
            reportCleanup(failure);
            throw failure;
          }
        } finally {
          unregister();
        }
      })();
      return closing;
    },
    pinObject(object) {
      return track(async () => {
        open();
        if (!(object instanceof MockPinnedObject) || !originals.has(object))
          throw fail("foreign-handle", "Unknown uploaded object");
        object.id();
        await writer.pin(originals.get(object)!, {
          metadata: object.metadata(),
          signal: abort.signal,
        });
      });
    },
    upload(draft, source, options) {
      return track(async () => {
        open();
        if (!(draft instanceof MockPinnedObject) || uploadedHandles.has(draft))
          throw fail("invalid-input", "Upload requires a new object handle");
        if (
          options &&
          Object.keys(options).some(
            (key) =>
              !["dataShards", "onShardUploaded", "parityShards"].includes(key),
          )
        )
          throw fail("unsupported", "Upload options are not simulated");
        const dataShards = options?.dataShards ?? 10;
        const parityShards = options?.parityShards ?? 20;
        // UploadOptions::validate (sia_storage_wasm/v0.8.5) refuses zero data
        // or parity shards and caps the total at MAX_TOTAL_SHARDS = 256. Its
        // redundancy and recovery-probability checks are not simulated, so a
        // caller outside that range still uploads here.
        if (
          !Number.isSafeInteger(dataShards) ||
          dataShards < 1 ||
          !Number.isSafeInteger(parityShards) ||
          parityShards < 1 ||
          dataShards + parityShards > 256
        )
          throw fail("invalid-input", "Invalid shard counts");
        const metadata = draft.metadata();
        draft.free();
        const bytes = await collectSource(
          source,
          maxBytes,
          abort.signal,
          (error) => {
            cleanupFailures.push(error);
          },
        );
        const file = await bytesFixture({ bytes, name: "sdk-upload" });
        const original = await writer.upload({
          file,
          metadata,
          signal: abort.signal,
        });
        const shardSize = 4_194_304;
        const slabs = Math.ceil(bytes.length / (dataShards * shardSize));
        for (let slabIndex = 0; slabIndex < slabs; slabIndex++) {
          for (
            let shardIndex = 0;
            shardIndex < dataShards + parityShards;
            shardIndex++
          ) {
            try {
              options?.onShardUploaded?.({
                elapsedMs: 0,
                hostKey: `ed25519:${shardIndex.toString(16).padStart(64, "0")}`,
                shardIndex,
                shardSize,
                slabIndex,
              });
            } catch {
              // WASM does not propagate JavaScript progress callback failures.
            }
          }
        }
        const object = new MockPinnedObject(original.id);
        object.updateMetadata(metadata);
        originals.set(object, original);
        uploadedHandles.add(object);
        return object;
      });
    },
  };
  const unregister = register(() => sdk.close());
  return sdk;
}

/** Joins source cancellation before the SDK can finish closing its run-owned writer. */
async function collectSource(
  source: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
  cleanupFailure: (error: Error) => void,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  const reader = source.getReader();
  const lifetime = ownReaderLifetime(reader, signal);
  let bytes = new Uint8Array();
  let length = 0;
  let complete = false;
  let error: unknown;
  try {
    for (;;) {
      signal.throwIfAborted();
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (failure) {
        lifetime.readFailed(failure);
        throw failure;
      }
      signal.throwIfAborted();
      if (part.done) break;
      let chunk: Uint8Array;
      try {
        chunk = boundedByteView(part.value, limit - length);
      } catch {
        throw fail(
          "limit",
          "Upload exceeds its byte allowance or has an invalid chunk",
        );
      }
      const needed = length + chunk.length;
      if (needed > bytes.length) {
        const next = new Uint8Array(
          Math.min(limit, Math.max(needed, 1024, bytes.length * 2)),
        );
        next.set(bytes.subarray(0, length));
        bytes = next;
      }
      bytes.set(chunk, length);
      length = needed;
    }
    complete = true;
  } catch (failure) {
    error = failure;
  }
  const cleanup = await lifetime.finish(complete, error);
  if (cleanup.failed) {
    const failure = new AggregateError(
      error === undefined ? [cleanup.error] : [error, cleanup.error],
      "Upload source cleanup failed",
    );
    cleanupFailure(failure);
    throw failure;
  }
  if (error !== undefined) {
    if (error instanceof Error) throw error;
    throw new Error("Upload source failed", { cause: error });
  }
  return bytes.slice(0, length);
}
