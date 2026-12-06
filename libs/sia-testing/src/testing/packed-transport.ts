/**
 * Packed sessions reachable over an owner connection. Each admitted session is a
 * direct packed simulator, so limits, mutation receipts, the cursor rule and
 * partial finalization stay one implementation; the wire only carries requests
 * and opaque byte copies.
 */
import { endpointShutdown } from "./diagnostics.js";
import { readJsonBody } from "./json-body.js";
import {
  PackedFinalizeError,
  type PackedObject,
  type PackedOptions,
  type PackedSdk,
  type PackedShardProgress,
  type PackedUpload,
} from "./packed.js";
import type {
  MockAccount,
  MockObjectEventSummary,
  MockObjectsCursor,
  MockObjectView,
} from "./object-events.js";
import { mockRuntime } from "./runtime.js";
import type { ActorRef, BrowserAccess, MockSia } from "./types.js";

export interface PackedDispatchInput {
  readonly access: BrowserAccess;
  readonly actor: ActorRef;
  readonly client: object;
  readonly credential: string;
  readonly signal: AbortSignal;
}
interface Session {
  readonly client: object;
  readonly credential: string;
  readonly objects: Map<string, PackedObject>;
  readonly release: () => void;
  readonly sdk: PackedSdk<"browser" | "node">;
  readonly uploads: Map<string, UploadRecord>;
}
/** One open upload, with the shard reports it has emitted so far. */
interface UploadRecord {
  readonly progress: PackedShardProgress[];
  readonly upload: PackedUpload<"browser" | "node">;
}
const metadataLimit = 1024;

export function createPackedTransport(
  mock: MockSia,
  requestBody: (
    request: Request,
    onCleanupError: (error: unknown) => void,
  ) => null | ReadableStream<Uint8Array>,
) {
  const sessions = new Map<string, Session>();
  const active = new Set<Promise<Response>>();
  const lifetime = new AbortController();
  const cleanupErrors: unknown[] = [];
  let closing: Promise<void> | undefined;
  let closed = false;
  function invalid(code = "invalid-input"): never {
    throw Object.assign(new Error("Invalid packed request"), { code });
  }
  function recorded(error: unknown) {
    if (!cleanupErrors.includes(error)) cleanupErrors.push(error);
  }
  /** Sessions and uploads are random ids; object ids stay opaque to the wire. */
  function identifier(value: unknown): string {
    if (typeof value !== "string" || !/^[a-f0-9-]{36}$/.test(value))
      return invalid();
    return value;
  }
  function required(value: unknown): string {
    if (typeof value !== "string" || !value) return invalid();
    return value;
  }
  function session(
    input: PackedDispatchInput,
    request: Request,
  ): { id: string; target: Session } {
    const id = identifier(new URL(request.url).searchParams.get("session"));
    const target = sessions.get(id);
    // A foreign session answers like a missing one so ids cannot be probed.
    if (
      !target ||
      target.client !== input.client ||
      target.credential !== input.credential
    )
      return invalid("not-found");
    return { id, target };
  }
  function upload(target: Session, value: unknown) {
    const found = target.uploads.get(identifier(value));
    if (!found) return invalid("not-found");
    return found;
  }
  /**
   * A cancelled request ends the upload it was driving, matching a caller-side
   * cancel. Session-wide reads and deletes ignore it so one abandoned call
   * cannot close a session other calls still use.
   */
  function cancelOn(
    signal: AbortSignal,
    target: PackedUpload<"browser" | "node">,
  ) {
    const cancel = () => target.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    return () => signal.removeEventListener("abort", cancel);
  }
  async function execute(
    request: Request,
    operation: string,
    input: PackedDispatchInput,
    signal: AbortSignal,
    bodyStream: null | ReadableStream<Uint8Array>,
  ): Promise<Response> {
    if (closed) invalid("closed");
    signal.throwIfAborted();
    if (operation === "packed-admit") {
      const body = await readJsonBody(bodyStream, signal);
      const { maxBytes, maxObjects, platform } = body;
      if (
        typeof maxBytes !== "number" ||
        typeof maxObjects !== "number" ||
        (platform !== "browser" && platform !== "node")
      )
        invalid();
      const sdk = mock.packedSdk({
        access: input.access,
        as: input.actor,
        maxBytes,
        maxObjects,
        platform,
      });
      const id = crypto.randomUUID();
      const release = mockRuntime(mock).onRunCleanup(input.access, async () => {
        sessions.delete(id);
        await sdk.close();
      });
      sessions.set(id, {
        client: input.client,
        credential: input.credential,
        objects: new Map(),
        release,
        sdk,
        uploads: new Map(),
      });
      return Response.json({ session: id });
    }
    const { id: sessionId, target } = session(input, request);
    if (operation === "packed-add") {
      // The body is the source bytes, so the upload travels in the query.
      const record = upload(
        target,
        new URL(request.url).searchParams.get("upload"),
      );
      if (!bodyStream) return invalid();
      const before = record.progress.length;
      const detach = cancelOn(signal, record.upload);
      try {
        const bytes = Number(await record.upload.add(bodyStream));
        return Response.json({
          bytes,
          shards: record.progress.slice(before),
        });
      } finally {
        detach();
      }
    }
    const body = await readJsonBody(bodyStream, signal);
    const id = typeof body.id === "string" ? body.id : undefined;
    if (operation === "packed-account")
      return Response.json(account(await target.sdk.account()));
    if (operation === "packed-object")
      return Response.json(view(await target.sdk.object(required(id))));
    if (operation === "packed-events") {
      const events = await target.sdk.objectEventSummaries(
        cursor(body.cursor),
        typeof body.limit === "number" ? body.limit : invalid(),
      );
      return Response.json(events.map(event));
    }
    if (operation === "packed-delete") {
      await target.sdk.deleteObject(required(id));
      return Response.json(null);
    }
    if (operation === "packed-upload") {
      const progress: PackedShardProgress[] = [];
      const selected =
        body.options === undefined ? {} : options(body.options);
      const created = target.sdk.uploadPacked({
        ...selected,
        // A callback cannot cross the connection, so the server keeps the
        // reports and returns them with the add that produced them.
        ...(body.progress === true
          ? { onShardUploaded: (shard: PackedShardProgress) => progress.push(shard) }
          : {}),
      });
      const uploadId = crypto.randomUUID();
      target.uploads.set(uploadId, { progress, upload: created });
      return Response.json({ upload: uploadId });
    }
    if (operation === "packed-finalize") {
      const settled = upload(target, body.upload).upload;
      const detach = cancelOn(signal, settled);
      const send = (object: PackedObject) => {
        target.objects.set(object.id(), object);
        return {
          createdAt: object.createdAt().toISOString(),
          id: object.id(),
          metadata: [...object.metadata()],
          size: object.size(),
          updatedAt: object.updatedAt().toISOString(),
        };
      };
      try {
        return Response.json({
          objects: (await settled.finalize()).map(send),
        });
      } catch (error) {
        if (!(error instanceof PackedFinalizeError)) throw error;
        // Only objects acknowledged before the failure cross the wire, and the
        // cause keeps the code the direct session would have thrown.
        return Response.json(
          {
            code: failureCode(error.cause),
            objects: error.objects.map(send),
          },
          { status: 409 },
        );
      } finally {
        detach();
      }
    }
    if (operation === "packed-cancel") {
      if (body.upload === undefined) {
        target.release();
        sessions.delete(sessionId);
        await target.sdk.close();
        return Response.json(null);
      }
      await upload(target, body.upload).upload.dispose();
      return Response.json(null);
    }
    if (operation === "packed-pin") {
      await target.sdk.pinObject(handle(target, id));
      return Response.json(null);
    }
    if (operation === "packed-metadata") {
      const object = handle(target, id);
      object.updateMetadata(metadata(body.metadata));
      await target.sdk.updateObjectMetadata(object);
      return Response.json(null);
    }
    invalid();
  }
  return {
    close() {
      if (closing) return closing;
      closed = true;
      closing = Promise.resolve().then(async () => {
        const installed = [...sessions.values()];
        sessions.clear();
        for (const target of installed) target.release();
        const results = await Promise.allSettled(
          installed.map((target) => target.sdk.close()),
        );
        for (const result of results)
          if (result.status === "rejected") recorded(result.reason);
        await Promise.allSettled([...active]);
        if (cleanupErrors.length)
          throw new AggregateError(
            cleanupErrors,
            "Packed endpoint cleanup failed",
          );
      });
      lifetime.abort(endpointShutdown());
      return closing;
    },
    dispatch(request: Request, operation: string, input: PackedDispatchInput) {
      if (closed)
        return Promise.reject(
          Object.assign(new Error("Packed endpoint is closed"), {
            code: "closed",
          }),
        );
      const signal = AbortSignal.any([
        request.signal,
        lifetime.signal,
        input.signal,
      ]);
      const work = Promise.resolve().then(async () => {
        const body = requestBody(request, recorded);
        const failures: unknown[] = [];
        let response: Response | undefined;
        try {
          response = await execute(request, operation, input, signal, body);
        } catch (error) {
          failures.push(error);
        }
        if (signal.aborted && body && !body.locked) {
          try {
            await body.cancel(signal.reason);
          } catch (error) {
            if (!failures.includes(error)) failures.push(error);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(
            failures,
            "Packed dispatch and body cancellation failed",
          );
        return response!;
      });
      active.add(work);
      void work.then(
        () => active.delete(work),
        (error: unknown) => {
          if (error instanceof AggregateError) recorded(error);
          active.delete(work);
        },
      );
      return work;
    },
  };
}
function account(value: MockAccount) {
  return {
    accountKey: value.accountKey,
    app: {
      description: value.app.description,
      id: value.app.id,
      ...(value.app.logoUrl === undefined
        ? {}
        : { logoUrl: value.app.logoUrl }),
      name: value.app.name,
      ...(value.app.serviceUrl === undefined
        ? {}
        : { serviceUrl: value.app.serviceUrl }),
    },
    lastUsed: value.lastUsed.toISOString(),
    maxPinnedData: value.maxPinnedData,
    pinnedData: value.pinnedData,
    pinnedSize: value.pinnedSize,
    ready: value.ready,
    remainingStorage: value.remainingStorage,
  };
}
function cursor(value: unknown): MockObjectsCursor | null {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object") return invalid();
  const record = value as Record<string, unknown>;
  const after = record.after;
  if (
    typeof after !== "string" ||
    !Number.isFinite(Date.parse(after)) ||
    typeof record.id !== "string"
  )
    return invalid();
  return { after: new Date(after), id: record.id };
}
function event(value: MockObjectEventSummary) {
  return {
    deleted: value.deleted,
    id: value.id,
    ...(value.object === undefined
      ? {}
      : {
          object: {
            createdAt: value.object.createdAt.toISOString(),
            id: value.object.id,
            metadata: [...value.object.metadata],
            size: value.object.size,
            updatedAt: value.object.updatedAt.toISOString(),
          },
        }),
    updatedAt: value.updatedAt.toISOString(),
  };
}
function failureCode(cause: unknown): string {
  return cause &&
    typeof cause === "object" &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : "unavailable";
}
function handle(target: Session, id: string | undefined) {
  if (typeof id !== "string" || !id) return invalid();
  const found = target.objects.get(id);
  if (!found) return invalid("foreign-handle");
  return found;
}
function invalid(code = "invalid-input"): never {
  throw Object.assign(new Error("Invalid packed request"), { code });
}
function metadata(value: unknown): Uint8Array {
  if (
    !Array.isArray(value) ||
    value.length > metadataLimit ||
    !value.every(
      (byte: unknown) =>
        Number.isInteger(byte) &&
        (byte as number) >= 0 &&
        (byte as number) <= 255,
    )
  )
    return invalid();
  return Uint8Array.from(value as number[]);
}
function options(value: unknown): PackedOptions {
  if (!value || typeof value !== "object") return invalid();
  const record = value as Record<string, unknown>;
  const supported = ["dataShards", "maxBufferedSlabs", "parityShards"];
  if (Object.keys(record).some((key) => !supported.includes(key)))
    return invalid();
  const count = (key: string): number | undefined => {
    const candidate = record[key];
    if (candidate === undefined) return undefined;
    return typeof candidate === "number" ? candidate : invalid();
  };
  const selected: { -readonly [K in keyof PackedOptions]: PackedOptions[K] } =
    {};
  const numeric = supported as (
    "dataShards" | "maxBufferedSlabs" | "parityShards"
  )[];
  for (const key of numeric) {
    const value = count(key);
    if (value !== undefined) selected[key] = value;
  }
  return selected;
}
function view(value: MockObjectView) {
  return {
    createdAt: value.createdAt().toISOString(),
    id: value.id(),
    metadata: [...value.metadata()],
    size: value.size(),
    updatedAt: value.updatedAt().toISOString(),
  };
}
