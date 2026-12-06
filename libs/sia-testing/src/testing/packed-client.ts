/**
 * A packed session over an owner connection. The server holds the direct
 * simulator, so this client only carries requests, opaque byte copies and the
 * partial-finalize outcome; it never interprets what the bytes contain.
 */
import { createMockCalls } from "./client.js";
import { domainError } from "./diagnostics.js";
import { collectPackedSource } from "./packed-collect.js";
import {
  type PackedAppKey,
  PackedFinalizeError,
  type PackedObject,
  packedObjectHandles,
  type PackedObjectState,
  type PackedOptions,
  type PackedSdk,
  type PackedShardProgress,
  type PackedUpload,
} from "./packed.js";
import type {
  MockAccount,
  MockObjectEventSummary,
  MockObjectSummary,
  MockObjectView,
} from "./object-events.js";
import type { MockCredential } from "./runtime.js";
import type { MockConnection } from "./transport.js";

export interface MockPackedSdkOptions<P extends "browser" | "node"> {
  readonly maxBytes: number;
  readonly maxObjects: number;
  readonly platform: P;
}

interface ObjectSummary {
  readonly createdAt: Date;
  readonly id: string;
  readonly metadata: Uint8Array;
  readonly size: number;
  readonly updatedAt: Date;
}
export function createMockPackedSdk<P extends "browser" | "node">(
  connection: MockConnection,
  credential: MockCredential,
  options: MockPackedSdkOptions<P>,
): PackedSdk<P> {
  const { lifetime, send } = createMockCalls(connection, credential);
  const objects = new WeakMap<PackedObject, PackedObjectState>();
  const uploads = new Set<PackedUpload<P>>();
  const pending = new Set<Promise<unknown>>();
  const errors: unknown[] = [];
  let admission: Promise<string> | undefined;
  let closing: Promise<void> | undefined;
  const key = Object.freeze(
    Object.defineProperties(Object.create(null), {
      // The identifier is the connection credential, so it needs no request.
      publicKey: { value: () => `ed25519:${credential.keyHex}` },
    }),
  ) as PackedAppKey;
  function authorize() {
    lifetime.signal.throwIfAborted();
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
    const result = Promise.resolve().then(() => {
      authorize();
      return work();
    });
    pending.add(result);
    void result.then(
      () => pending.delete(result),
      () => pending.delete(result),
    );
    return result;
  }
  function admitted(): Promise<string> {
    if (admission) return admission;
    const current = (admission = (async () => {
      const response = await send(
        "packed-admit",
        {},
        {
          body: JSON.stringify({
            maxBytes: options.maxBytes,
            maxObjects: options.maxObjects,
            platform: options.platform,
          }),
          signal: lifetime.signal,
        },
      );
      const value: unknown = await response.json();
      if (!response.ok) throw replyError(response, "packed-admit", value);
      return readIdentifier(value, "session");
    })());
    // An allowance failure must stay retryable instead of being remembered.
    void current.catch(() => {
      if (admission === current) admission = undefined;
    });
    return current;
  }
  async function call(
    operation: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await send(
      operation,
      { session: await admitted() },
      { body: JSON.stringify(body), signal },
    );
    const value: unknown = await response.json();
    if (!response.ok) throw replyError(response, operation, value);
    return value;
  }
  const sdk: PackedSdk<P> = {
    account() {
      return track(async () =>
        readAccount(await call("packed-account", {}, lifetime.signal)),
      );
    },
    appKey() {
      authorize();
      return key;
    },
    close() {
      if (closing) return closing;
      lifetime.abort();
      closing = (async () => {
        await Promise.allSettled(
          [...uploads].map((upload) => upload.dispose()),
        );
        await Promise.allSettled([...pending]);
        const session = await admission?.catch(() => undefined);
        // The aborted lifetime would cancel this request before it reached the
        // endpoint, and the session reservation then survives until run cleanup.
        // An endpoint that is already gone holds no session either, so only
        // source cleanup failures reach the caller.
        if (session)
          await send(
            "packed-cancel",
            { session },
            { body: JSON.stringify({}), standalone: true },
          ).catch(() => undefined);
        if (errors.length)
          throw new AggregateError(errors, "Packed source cleanup failed");
      })();
      return closing;
    },
    deleteObject(id: string) {
      return track(async () => {
        await call("packed-delete", { id }, lifetime.signal);
      });
    },
    object(id: string) {
      return track(async () =>
        readView(await call("packed-object", { id }, lifetime.signal)),
      );
    },
    objectEventSummaries(cursor, limit) {
      return track(async () =>
        readEvents(
          await call(
            "packed-events",
            {
              cursor: cursor
                ? { after: cursor.after.toISOString(), id: cursor.id }
                : null,
              limit,
            },
            lifetime.signal,
          ),
          limit,
        ),
      );
    },
    pinObject(object) {
      let id: string;
      try {
        id = owned(object).id;
      } catch (error) {
        return Promise.resolve().then(() => {
          throw error;
        });
      }
      return track(async () => {
        await call("packed-pin", { id }, lifetime.signal);
      });
    },
    updateObjectMetadata(object) {
      let id: string;
      let bytes: Uint8Array;
      try {
        const record = owned(object);
        id = record.id;
        bytes = new Uint8Array(record.metadata);
      } catch (error) {
        return Promise.resolve().then(() => {
          throw error;
        });
      }
      return track(async () => {
        await call(
          "packed-metadata",
          { id, metadata: [...bytes] },
          lifetime.signal,
        );
      });
    },
    uploadPacked(configuration: PackedOptions = {}) {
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
      const dataShards = configuration.dataShards ?? 10;
      const parityShards = configuration.parityShards ?? 20;
      // UploadOptions::validate caps the total at 256 shards, so the two
      // surfaces refuse the same geometry at the same moment.
      if (dataShards + parityShards > 256)
        throw fail("invalid-input", "Unsupported packed configuration");
      const cancelled = new AbortController();
      const uploadSignal = () =>
        AbortSignal.any([lifetime.signal, cancelled.signal]);
      const failures: unknown[] = [];
      const shardBytes = 4_194_304;
      const slabCapacity = dataShards * shardBytes;
      const packedNumber = (value: number) =>
        (options.platform === "node"
          ? BigInt(value)
          : value) as P extends "node" ? bigint : number;
      let admittedUpload: Promise<string> | undefined;
      let busy = false;
      let ended = false;
      let sent = 0;
      let current: Promise<unknown> | undefined;
      let disposal: Promise<void> | undefined;
      let freed = false;
      function available() {
        authorize();
        uploadSignal().throwIfAborted();
        if (busy) throw fail("busy", "Packed operation is in progress");
        if (ended) throw fail("closed", "Packed upload is finished");
      }
      function run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        try {
          available();
        } catch (error) {
          return Promise.resolve().then(() => {
            throw error;
          });
        }
        busy = true;
        const result = track(() => work(uploadSignal()));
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
      function uploadAdmitted(): Promise<string> {
        if (admittedUpload) return admittedUpload;
        const opening = (admittedUpload = (async () => {
          const response = await send(
            "packed-upload",
            { session: await admitted() },
            {
              body: JSON.stringify({
                options: configuration,
                progress: configuration.onShardUploaded !== undefined,
              }),
              signal: uploadSignal(),
            },
          );
          const value: unknown = await response.json();
          if (!response.ok) throw replyError(response, "packed-upload", value);
          return readIdentifier(value, "upload");
        })());
        void opening.catch(() => {
          if (admittedUpload === opening) admittedUpload = undefined;
        });
        return opening;
      }
      const upload: PackedUpload<P> = {
        add(stream) {
          return run(async (signal) => {
            const uploadId = await uploadAdmitted();
            let read = 0;
            let bytes: Uint8Array;
            try {
              bytes = await collectPackedSource(
                stream,
                options.maxBytes - sent,
                signal,
                (error) => {
                  failures.push(error);
                  errors.push(error);
                },
                (length) => {
                  read = length;
                },
              );
            } catch (error) {
              // The SDK keeps bytes read before a failure as padding in the
              // current slab and counts them in length() and remaining().
              sent += read;
              throw error;
            }
            const session = await admitted();
            const response = await send(
              "packed-add",
              { session, upload: uploadId },
              { body: new Uint8Array(bytes), signal: signal },
            );
            const value: unknown = await response.json();
            if (!response.ok) throw replyError(response, "packed-add", value);
            if (
              !value ||
              typeof value !== "object" ||
              !("bytes" in value) ||
              value.bytes !== bytes.length
            )
              return unresolvable();
            // Count the add before reporting, so a listener reading length()
            // or slabs() sees the bytes whose shards it was handed.
            sent += bytes.length;
            for (const shard of readShards(
              (value as Record<string, unknown>).shards,
            ))
              try {
                configuration.onShardUploaded?.(shard);
              } catch {
                // A throwing listener must not fail the add or drop later
                // shards, matching the direct session.
              }
            return (
              options.platform === "node" ? BigInt(bytes.length) : bytes.length
            ) as P extends "node" ? bigint : number;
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
            ended = true;
            uploads.delete(upload);
            const uploadId = await admittedUpload?.catch(() => undefined);
            // A cancelled client cannot deliver cleanup; the run closes the session instead.
            if (uploadId && !lifetime.signal.aborted) {
              try {
                await send(
                  "packed-cancel",
                  { session: await admitted() },
                  {
                    body: JSON.stringify({ upload: uploadId }),
                    // The upload's own signal is already aborted here, so the
                    // cancel would reject with the abort it just caused.
                    signal: lifetime.signal,
                  },
                );
              } catch (error) {
                failures.push(error);
                errors.push(error);
              }
            }
            if (failures.length)
              throw new AggregateError(
                failures,
                "Packed source cleanup failed",
              );
          })();
          return disposal;
        },
        finalize() {
          return run(async (signal) => {
            ended = true;
            const uploadId = await uploadAdmitted();
            const response = await send(
              "packed-finalize",
              { session: await admitted() },
              { body: JSON.stringify({ upload: uploadId }), signal: signal },
            );
            const value: unknown = await response.json();
            if (response.status === 409 && partial(value))
              throw new PackedFinalizeError(
                domainError("packed-finalize", value),
                value.objects.map((entry) =>
                  handle({
                    ...readObjectSummary(entry),
                    dataShards,
                    parityShards,
                  }),
                ),
              );
            if (!response.ok)
              throw replyError(response, "packed-finalize", value);
            if (
              !value ||
              typeof value !== "object" ||
              !("objects" in value) ||
              !Array.isArray(value.objects)
            )
              return unresolvable();
            return value.objects.map((entry) =>
              handle({ ...readObjectSummary(entry), dataShards, parityShards }),
            );
          });
        },
        free() {
          if (freed) return;
          freed = true;
          ended = true;
          // Dispose waits for the add in flight and records each cleanup
          // failure, so a failing free cannot become an unobserved rejection.
          // Only a failure dispose did not record (a bug in cleanup itself)
          // needs adding here, and the wrapper is flattened so close() reports
          // the causes once instead of nesting them.
          void this.dispose().catch((error) => {
            const causes =
              error instanceof AggregateError ? error.errors : [error];
            for (const cause of causes)
              if (!errors.includes(cause)) errors.push(cause);
          });
        },
        length() {
          return packedNumber(sent);
        },
        optimalDataSize() {
          return packedNumber(slabCapacity);
        },
        remaining() {
          return packedNumber(slabCapacity - (sent % slabCapacity));
        },
        slabs() {
          return packedNumber(Math.ceil(sent / slabCapacity));
        },
        [Symbol.dispose]() {
          this.free();
        },
      };
      uploads.add(upload);
      return upload;
    },
  };
  return sdk;
}
function fail(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}
function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function partial(value: unknown): value is { objects: unknown[] } {
  return (
    !!value &&
    typeof value === "object" &&
    "objects" in value &&
    Array.isArray(value.objects)
  );
}
function readAccount(value: unknown): MockAccount {
  if (!value || typeof value !== "object") return unresolvable();
  const record = value as Record<string, unknown>;
  const app = record.app;
  if (!app || typeof app !== "object") return unresolvable();
  const details = app as Record<string, unknown>;
  if (
    typeof record.accountKey !== "string" ||
    typeof details.description !== "string" ||
    typeof details.id !== "string" ||
    (details.logoUrl !== undefined && typeof details.logoUrl !== "string") ||
    typeof details.name !== "string" ||
    (details.serviceUrl !== undefined &&
      typeof details.serviceUrl !== "string") ||
    typeof record.ready !== "boolean"
  )
    return unresolvable();
  for (const key of [
    "maxPinnedData",
    "pinnedData",
    "pinnedSize",
    "remainingStorage",
  ]) {
    const candidate = record[key];
    if (!Number.isSafeInteger(candidate) || Number(candidate) < 0)
      return unresolvable();
  }
  return {
    accountKey: record.accountKey,
    app: {
      description: details.description,
      id: details.id,
      logoUrl: details.logoUrl,
      name: details.name,
      serviceUrl: details.serviceUrl,
    },
    lastUsed: readDate(record.lastUsed),
    maxPinnedData: Number(record.maxPinnedData),
    pinnedData: Number(record.pinnedData),
    pinnedSize: Number(record.pinnedSize),
    ready: record.ready,
    remainingStorage: Number(record.remainingStorage),
  };
}
function readDate(value: unknown): Date {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    return unresolvable();
  return new Date(value);
}
function readEvents(value: unknown, limit: number): MockObjectEventSummary[] {
  if (!Array.isArray(value) || value.length > limit) return unresolvable();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") return unresolvable();
    const record = entry as Record<string, unknown>;
    if (typeof record.deleted !== "boolean" || typeof record.id !== "string")
      return unresolvable();
    return {
      deleted: record.deleted,
      id: record.id,
      object:
        record.object === undefined ? undefined : readSummary(record.object),
      updatedAt: readDate(record.updatedAt),
    };
  });
}
function readIdentifier(value: unknown, key: "session" | "upload"): string {
  const found =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)[key]
      : undefined;
  if (typeof found !== "string" || !/^[a-f0-9-]{36}$/.test(found))
    return unresolvable();
  return found;
}
function readMetadata(value: unknown): Uint8Array {
  if (
    !Array.isArray(value) ||
    !value.every(
      (byte: unknown) =>
        Number.isInteger(byte) && Number(byte) >= 0 && Number(byte) <= 255,
    )
  )
    return unresolvable();
  return Uint8Array.from(value as number[]);
}
function readObjectSummary(value: unknown): ObjectSummary {
  if (!value || typeof value !== "object") return unresolvable();
  const record = value as Record<string, unknown>;
  const createdAt = new Date(String(record.createdAt));
  const updatedAt = new Date(String(record.updatedAt));
  if (
    !isIdentifier(record.id) ||
    typeof record.size !== "number" ||
    !Number.isSafeInteger(record.size) ||
    record.size < 0 ||
    !Array.isArray(record.metadata) ||
    !record.metadata.every(
      (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
    ) ||
    Number.isNaN(createdAt.getTime()) ||
    Number.isNaN(updatedAt.getTime())
  )
    return unresolvable();
  return {
    createdAt,
    id: record.id,
    metadata: Uint8Array.from(record.metadata as number[]),
    size: record.size,
    updatedAt,
  };
}

function readShards(value: unknown): PackedShardProgress[] {
  if (!Array.isArray(value)) return unresolvable();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") return unresolvable();
    const shard = entry as Record<string, unknown>;
    if (
      typeof shard.elapsedMs !== "number" ||
      typeof shard.hostKey !== "string" ||
      typeof shard.shardIndex !== "number" ||
      typeof shard.shardSize !== "number" ||
      typeof shard.slabIndex !== "number"
    )
      return unresolvable();
    return {
      elapsedMs: shard.elapsedMs,
      hostKey: shard.hostKey,
      shardIndex: shard.shardIndex,
      shardSize: shard.shardSize,
      slabIndex: shard.slabIndex,
    };
  });
}
function readSummary(value: unknown): MockObjectSummary {
  if (!value || typeof value !== "object") return unresolvable();
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    !Number.isSafeInteger(record.size) ||
    Number(record.size) < 0
  )
    return unresolvable();
  return {
    createdAt: readDate(record.createdAt),
    id: record.id,
    metadata: readMetadata(record.metadata),
    size: Number(record.size),
    updatedAt: readDate(record.updatedAt),
  };
}
function readView(value: unknown): MockObjectView {
  if (!value || typeof value !== "object") return unresolvable();
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    !Number.isSafeInteger(record.size) ||
    Number(record.size) < 0
  )
    return unresolvable();
  const createdAt = readDate(record.createdAt);
  const metadata = readMetadata(record.metadata);
  const updatedAt = readDate(record.updatedAt);
  // A connection view is one request's snapshot; each getter hands out a copy.
  return {
    createdAt: () => new Date(createdAt.getTime()),
    id: () => record.id as string,
    metadata: () => new Uint8Array(metadata),
    size: () => Number(record.size),
    updatedAt: () => new Date(updatedAt.getTime()),
  };
}
function replyError(response: Response, operation: string, value: unknown) {
  return response.status === 0
    ? fail("unavailable", "Invalid packed response")
    : domainError(operation, value);
}
function unresolvable(): never {
  throw fail("unavailable", "Invalid packed response");
}
