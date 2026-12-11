/**
 * Runs the batch against a hand-written session double.
 *
 * The double decides what every SDK call answers, so these tests prove how the
 * batch classifies those answers. They prove nothing about Sia: a native write,
 * a host transfer and a real pin are all outside what a double can show.
 */
import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import {
  type PooledItem,
  runUploadBatch,
  type ShardReport,
  type WriteObject,
} from "../src/batch.ts";
import { SLAB_BYTES } from "../src/geometry.ts";

interface Deferred {
  readonly promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const tick = (): Promise<void> =>
  new Promise((settle) => setTimeout(settle, 0));

interface Behaviour {
  addError?: Error;
  cleanupFails?: boolean;
  finalizeCount?: (accepted: number) => number;
  finalizeError?: Error;
  gate?: () => Promise<void>;
  objectBytes?: (bytes: number) => number;
  objectIdError?: (calls: number) => Error | undefined;
  pinError?: (id: string) => Error | undefined;
  pinGate?: () => Promise<void>;
  refuseEverything?: boolean;
  refuseShardCallback?: boolean;
  shortAdd?: boolean;
}

interface FakeObject extends WriteObject {
  freed: number;
  metadata: Uint8Array | undefined;
}

function item(
  id: string,
  size: number,
  extra: Partial<PooledItem> = {},
): PooledItem {
  return {
    id,
    open: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(size);
          if (size > 0) controller.enqueue(chunk);
          controller.close();
        },
      }),
    size,
    ...extra,
  };
}

function makeSession(behaviour: Behaviour = {}) {
  const state = {
    adds: 0,
    cancels: 0,
    finalizes: 0,
    freedHandles: 0,
    handles: 0,
    idCalls: 0,
    maxPinsInFlight: 0,
    maxRunning: 0,
    options: [] as {
      dataShards?: number;
      maxBufferedSlabs?: number;
      onShardUploaded?: (shard: ShardReport) => void;
      parityShards?: number;
    }[],
    pins: [] as string[],
    pinsInFlight: 0,
    running: 0,
    shardOffers: 0,
  };
  const objects: FakeObject[] = [];

  const session = {
    async pinObject(object: WriteObject): Promise<void> {
      const id = object.id();
      state.pinsInFlight++;
      state.maxPinsInFlight = Math.max(
        state.maxPinsInFlight,
        state.pinsInFlight,
      );
      try {
        await behaviour.pinGate?.();
        // The batch must not free an object before its pin returns.
        if ((object as FakeObject).freed > 0)
          throw new Error("object freed before its pin returned");
        const error = behaviour.pinError?.(id);
        if (error) throw error;
        state.pins.push(id);
      } finally {
        state.pinsInFlight--;
      }
    },
    async updateObjectMetadata(): Promise<void> {
      await Promise.resolve();
    },
    uploadPacked(
      options: {
        dataShards?: number;
        maxBufferedSlabs?: number;
        onShardUploaded?: (shard: ShardReport) => void;
        parityShards?: number;
      } = {},
    ) {
      state.options.push(options);
      if (options.onShardUploaded) state.shardOffers++;
      if (behaviour.refuseShardCallback && options.onShardUploaded)
        throw new Error("unsupported packed configuration");
      // A port that fails for a reason that has nothing to do with the callback.
      if (behaviour.refuseEverything) throw new Error("native module is gone");
      state.handles++;
      let accepted = 0;
      return {
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          state.adds++;
          state.running++;
          state.maxRunning = Math.max(state.maxRunning, state.running);
          try {
            await behaviour.gate?.();
            if (behaviour.addError && state.adds === 1)
              throw behaviour.addError;
            let bytes = 0;
            for await (const chunk of stream) bytes += chunk.byteLength;
            const reported = behaviour.objectBytes?.(bytes) ?? bytes;
            const short = behaviour.shortAdd === true && state.adds === 1;
            if (short) return reported - 1;
            accepted++;
            return reported;
          } finally {
            state.running--;
          }
        },
        cancel(): void {
          state.cancels++;
        },
        async finalize(): Promise<FakeObject[]> {
          await Promise.resolve();
          state.finalizes++;
          if (behaviour.finalizeError) throw behaviour.finalizeError;
          const count = behaviour.finalizeCount?.(accepted) ?? accepted;
          return Array.from({ length: count }, (_, index) => {
            const object: FakeObject = {
              free(): void {
                object.freed++;
                if (behaviour.cleanupFails)
                  throw new Error("object free failed");
              },
              freed: 0,
              id: () => {
                state.idCalls++;
                const error = behaviour.objectIdError?.(state.idCalls);
                if (error) throw error;
                return `obj-${state.handles}-${index}`;
              },
              metadata: undefined,
              updateMetadata(metadata: Uint8Array): void {
                object.metadata = metadata;
              },
            };
            objects.push(object);
            return object;
          });
        },
        free(): void {
          state.freedHandles++;
          if (behaviour.cleanupFails) throw new Error("handle free failed");
        },
      };
    },
  };

  return { objects, session, state };
}

function streamOf(bytes: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

// One item per group, so a test can count commits.
const ONE_PER_GROUP = { maxBytes: 1, maxItems: 1 };

it("runs two commits at once only when commits is two", async () => {
  const gates: Deferred[] = [];
  const gate = (): Promise<void> => {
    const next = deferred();
    gates.push(next);
    return next.promise;
  };
  const two = makeSession({ gate });
  const both = runUploadBatch([item("a", 10), item("b", 10)], {
    commits: 2,
    groups: ONE_PER_GROUP,
    session: two.session,
    slabDepth: 1,
  });
  await tick();
  expect(gates).toHaveLength(2);
  expect(two.state.maxRunning).toBe(2);
  for (const next of gates) next.resolve();
  await both;

  const one = makeSession({ gate });
  const serial = runUploadBatch([item("a", 10), item("b", 10)], {
    commits: 1,
    groups: ONE_PER_GROUP,
    session: one.session,
    slabDepth: 1,
  });
  await tick();
  expect(gates).toHaveLength(3);
  gates[2]!.resolve();
  await tick();
  expect(gates).toHaveLength(4);
  expect(one.state.maxRunning).toBe(1);
  gates[3]!.resolve();
  await serial;
});

it("passes the shard count and buffer depth to the session", async () => {
  const fake = makeSession();
  await runUploadBatch([item("a", 10)], {
    commits: 1,
    session: fake.session,
    slabDepth: 3,
  });
  expect(fake.state.options).toEqual([
    { dataShards: 10, maxBufferedSlabs: 3, parityShards: 20 },
  ]);
});

it("a source that will not open is never added", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch(
    [
      item("broken", 10, {
        open: () => {
          throw new Error("cannot read broken");
        },
      }),
    ],
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  expect(outcomes).toMatchObject([
    {
      committed: false,
      error: "cannot read broken",
      ok: false,
      retryable: true,
    },
  ]);
  expect(outcomes[0]).toMatchObject({ cause: new Error("cannot read broken") });
  expect(fake.state.adds).toBe(0);
  expect(fake.state.finalizes).toBe(0);
});

it("a short add refuses the whole commit", async () => {
  const fake = makeSession({ shortAdd: true });
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({
    committed: false,
    error: "Sia accepted 9 bytes of 10",
    ok: false,
    retryable: true,
  });
  expect(outcomes[1]).toMatchObject({
    committed: false,
    ok: false,
    retryable: true,
  });
  // The handle already holds item a's bytes, so finalizing would commit an
  // object the caller cannot name. Nothing is committed.
  expect(fake.state.finalizes).toBe(0);
  expect(fake.state.freedHandles).toBe(1);
});

it("a source that ends short fails only its own item", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch(
    [item("short", 10, { open: () => streamOf(5) }), item("b", 20)],
    {
      commits: 1,
      groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
      session: fake.session,
      slabDepth: 1,
    },
  );
  expect(outcomes[0]).toMatchObject({
    committed: false,
    error: "A source produced 5 bytes for an item declared as 10",
    ok: false,
    retryable: true,
  });
  expect(outcomes[1]).toEqual({ objectId: "obj-1-0", ok: true });
  expect(fake.state.finalizes).toBe(1);
});

it("a source longer than its declared size fails its own item before it is staged", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch(
    [item("long", 10, { open: () => streamOf(15) }), item("b", 20)],
    {
      commits: 1,
      groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
      session: fake.session,
      slabDepth: 1,
    },
  );
  expect(outcomes[0]).toMatchObject({
    committed: false,
    error: "A source produced more than the 10 bytes declared for it",
    ok: false,
    retryable: true,
  });
  expect(outcomes[1]).toEqual({ objectId: "obj-1-0", ok: true });
  expect(fake.state.finalizes).toBe(1);
});

it("an empty file is refused without opening a commit", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch([item("empty", 0), item("a", 10)], {
    commits: 1,
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes).toEqual([
    {
      committed: false,
      error: "Empty files cannot be pinned to Sia",
      ok: false,
      retryable: false,
    },
    { objectId: "obj-1-0", ok: true },
  ]);
  expect(fake.state.adds).toBe(1);
});

it("a metadata getter that throws spends no commit", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch(
    [
      item("a", 10, {
        metadata: () => {
          throw new Error("name is blank");
        },
      }),
    ],
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  expect(outcomes).toEqual([
    {
      cause: new Error("name is blank"),
      committed: false,
      error: "name is blank",
      ok: false,
      retryable: false,
    },
  ]);
  expect(fake.state.adds).toBe(0);
  expect(fake.state.finalizes).toBe(0);
  expect(fake.state.freedHandles).toBe(1);
});

it("reads metadata before the write and applies it after finalize", async () => {
  const order: string[] = [];
  const fake = makeSession();
  const session = {
    ...fake.session,
    async updateObjectMetadata(): Promise<void> {
      order.push("updateMetadata");
      await fake.session.updateObjectMetadata();
    },
    uploadPacked(options?: never) {
      const handle = fake.session.uploadPacked(options);
      return {
        ...handle,
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          order.push("add");
          return await handle.add(stream);
        },
        async finalize() {
          order.push("finalize");
          return await handle.finalize();
        },
      };
    },
  };
  const metadata = new Uint8Array([1, 2, 3]);
  await runUploadBatch(
    [
      item("a", 10, {
        metadata: () => {
          order.push("metadata");
          return metadata;
        },
      }),
    ],
    { commits: 1, session, slabDepth: 1 },
  );
  expect(order).toEqual(["metadata", "add", "finalize", "updateMetadata"]);
  expect(fake.objects.at(0)?.metadata).toEqual(metadata);
});

it("an add failure is retryable until the caller's predicate rejects it", async () => {
  const refused = new Error("destination refused");
  const fake = makeSession({ addError: refused });
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    isRetryable: (error) => error !== refused,
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({
    committed: false,
    error: "destination refused",
    retryable: false,
  });
  // A failed add registers no object, so the rest of the group still commits.
  expect(outcomes[1]).toEqual({ objectId: "obj-1-0", ok: true });
  expect(fake.state.finalizes).toBe(1);
});

it("a predicate that throws leaves the add failure retryable", async () => {
  const fake = makeSession({ addError: new Error("transport reset") });
  const outcomes = await runUploadBatch([item("a", 10)], {
    commits: 1,
    isRetryable: () => {
      throw new Error("predicate bug");
    },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({ retryable: true });
});

it("a port that refuses the shard callback uploads without progress", async () => {
  const fake = makeSession({ refuseShardCallback: true });
  const progress: unknown[] = [];
  const unavailable: unknown[] = [];
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: 1, maxItems: 1 },
    onProgress: (event) => progress.push(event),
    onProgressUnavailable: (error) => unavailable.push(error),
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
  // The first group offers the callback, is refused, and opens without it; the
  // second group never offers it again. The refused call returns no handle, so
  // two handles exist for two groups.
  expect(fake.state.shardOffers).toBe(1);
  expect(fake.state.handles).toBe(2);
  expect(unavailable).toHaveLength(1);
  expect(progress).toHaveLength(0);
});

it("a port that refuses for another reason does not blame progress", async () => {
  const fake = makeSession({ refuseEverything: true });
  const unavailable: unknown[] = [];
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    onProgress: () => undefined,
    onProgressUnavailable: (error) => unavailable.push(error),
    session: fake.session,
    slabDepth: 1,
  });
  // The second open failed too, so the first refusal was not about the shard
  // callback: progress was never the problem, and the group's own error says
  // what was.
  expect(unavailable).toHaveLength(0);
  expect(fake.state.shardOffers).toBe(1);
  expect(fake.state.handles).toBe(0);
  for (const outcome of outcomes)
    expect(outcome).toMatchObject({
      committed: false,
      error: "native module is gone",
      ok: false,
      retryable: true,
    });
});

it("a throwing onProgressUnavailable leaves the upload succeeding", async () => {
  const fake = makeSession({ refuseShardCallback: true });
  const outcomes = await runUploadBatch([item("a", 10)], {
    commits: 1,
    onProgress: () => undefined,
    onProgressUnavailable: () => {
      throw new Error("listener bug");
    },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({ ok: true });
});

it("announces each item's outcome as it is fixed", async () => {
  const fake = makeSession({ addError: new Error("busy") });
  const settled: string[] = [];
  let through = 0;
  const outcomes = await runUploadBatch([item("a", 10), item("b", 0)], {
    commits: 1,
    onItemSettled: (id) => {
      settled.push(id);
      through += 1;
      // A listener that throws must not fail the write it describes.
      if (through === 1) throw new Error("listener broke");
    },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[1]).toMatchObject({ committed: false });
  expect(settled).toEqual(["b", "a"]);
});

it("a refused add releases the source it never read", async () => {
  const fake = makeSession({ addError: new Error("busy") });
  let cancelled = false;
  const outcomes = await runUploadBatch(
    [
      {
        id: "a",
        open: () =>
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
            pull() {
              // The add is refused before it reads, so the stream never pulls.
            },
          }),
        size: 10,
      },
    ],
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  expect(outcomes[0]).toMatchObject({ committed: false, ok: false });
  expect(cancelled).toBe(true);
});

it("duplicate item ids keep each group inside the byte cap", async () => {
  const fake = makeSession();
  const perHandle: number[] = [];
  const session = {
    ...fake.session,
    uploadPacked: (
      options: {
        onShardUploaded?: (shard: ShardReport) => void;
      } = {},
    ) => {
      const handle = fake.session.uploadPacked(options);
      const at = perHandle.push(0) - 1;
      return {
        ...handle,
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          const bytes = await handle.add(stream);
          perHandle[at]! += bytes;
          return bytes;
        },
      };
    },
  };
  const outcomes = await runUploadBatch(
    [item("y", 90), item("x", 5), item("x", 100)],
    {
      commits: 2,
      groups: { maxBytes: 100, maxItems: 10 },
      session,
      slabDepth: 1,
    },
  );
  expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
  // The 100-byte and 90-byte items may not share a handle, or the commit
  // swallows bytes the caller capped.
  expect(perHandle.every((bytes) => bytes <= 100)).toBe(true);
  expect([...perHandle].sort((a, b) => a - b)).toEqual([95, 100]);
});

it("an unusable item size fails only that item", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch(
    [
      {
        id: "bad",
        open: () => new ReadableStream<Uint8Array>(),
        size: -1,
      },
      item("a", 10),
    ],
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  expect(outcomes[0]).toMatchObject({
    committed: false,
    ok: false,
    retryable: false,
  });
  expect(outcomes[1]).toMatchObject({ ok: true });
});

it("a failed finalize marks every member committed with no id", async () => {
  const fake = makeSession({ finalizeError: new Error("slab refused") });
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    session: fake.session,
    slabDepth: 1,
  });
  for (const outcome of outcomes)
    expect(outcome).toMatchObject({
      acknowledgedObjectIds: [],
      committed: true,
      error: "slab refused",
      ok: false,
    });
});

it("a finalize that returns the wrong number of objects commits them with no id", async () => {
  const fake = makeSession({ finalizeCount: () => 1 });
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toEqual({
    acknowledgedObjectIds: [],
    committed: true,
    error: "Sia returned 1 objects for 2 items",
    ok: false,
  });
  expect(outcomes[1]).toEqual(outcomes[0]);
});

it("a failed pin commits one member and leaves the other uploaded", async () => {
  const fake = makeSession({
    pinError: (id) => (id === "obj-1-0" ? new Error("pin refused") : undefined),
  });
  const outcomes = await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({
    acknowledgedObjectIds: ["obj-1-0"],
    committed: true,
    error: "pin refused",
    ok: false,
  });
  expect(outcomes[1]).toEqual({ objectId: "obj-1-1", ok: true });
  expect(fake.state.pins).toEqual(["obj-1-1"]);
});

it("pins a commit's objects concurrently", async () => {
  let started = 0;
  const release = deferred();
  // A serial loop would leave only one pin in flight and park the rest of this
  // gate, so the timeout keeps the test from hanging instead of failing.
  const failsafe = setTimeout(() => release.resolve(), 250);
  const fake = makeSession({
    pinGate: async () => {
      started += 1;
      if (started === 4) release.resolve();
      await release.promise;
    },
  });
  try {
    const outcomes = await runUploadBatch(
      ["a", "b", "c", "d", "e", "f"].map((id) => item(id, 10)),
      { commits: 1, session: fake.session, slabDepth: 1 },
    );
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    // Six pins share one bound of four.
    expect(fake.state.maxPinsInFlight).toBe(4);
    expect(started).toBe(6);
  } finally {
    clearTimeout(failsafe);
  }
});

it("a file withdrawn while its pin waits for a permit is not pinned", async () => {
  const release = deferred();
  let started = 0;
  const abort = new AbortController();
  const fake = makeSession({
    pinGate: async () => {
      started += 1;
      await release.promise;
    },
  });
  const writing = runUploadBatch(
    ["a", "b", "c", "d"]
      .map((id) => item(id, 10))
      .concat(item("e", 10, { signal: abort.signal })),
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  for (let i = 0; i < 20 && started < 4; i += 1) await tick();
  // The fifth pin is still waiting for a permit, so the withdrawal lands
  // before its request starts.
  abort.abort();
  release.resolve();
  const settled = await writing;
  expect(fake.state.pins).toHaveLength(4);
  expect(settled[4]).toMatchObject({
    committed: true,
    error: "Upload cancelled before the object pin started",
    ok: false,
  });
});

it("a batch stopped while its pins queue does not pin the rest", async () => {
  const release = deferred();
  let started = 0;
  const abort = new AbortController();
  const fake = makeSession({
    pinGate: async () => {
      started += 1;
      await release.promise;
    },
  });
  const writing = runUploadBatch(
    ["a", "b", "c", "d", "e"].map((id) => item(id, 10)),
    {
      commits: 1,
      session: fake.session,
      signal: abort.signal,
      slabDepth: 1,
    },
  );
  for (let i = 0; i < 20 && started < 4; i += 1) await tick();
  // The fifth pin is still waiting for a permit, so the batch abort lands
  // before its request starts.
  abort.abort();
  release.resolve();
  const settled = await writing;
  expect(fake.state.pins).toHaveLength(4);
  expect(settled[4]).toMatchObject({
    committed: true,
    error: "Upload cancelled before the object pin started",
    ok: false,
  });
});

it("frees a group's finalized objects when the group rejects", async () => {
  const abort = new AbortController();
  const fake = makeSession({
    // The lookup that throws comes after the first item queued its pin, which
    // is the case that defers the group's cleanup, and it throws again in the
    // catch that reads the ids, so the group rejects.
    objectIdError: (calls) =>
      calls >= 2 ? new Error("object id unavailable") : undefined,
  });
  await expect(
    runUploadBatch([item("a", 10), item("b", 10)], {
      commits: 1,
      session: fake.session,
      signal: abort.signal,
      slabDepth: 1,
    }),
  ).rejects.toThrow("object id unavailable");
  // A group that rejects still frees what it finalized and drops its abort
  // listener, so the rejection does not leak either.
  expect(fake.objects.map((object) => object.freed)).toEqual([1, 1]);
  expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
});

it("releases the commit permit while a pin is in flight", async () => {
  const pinStarted = deferred();
  const releasePin = deferred();
  const fake = makeSession({
    pinGate: async () => {
      pinStarted.resolve();
      await releasePin.promise;
    },
  });
  const writing = runUploadBatch([item("a", 10), item("b", 10)], {
    commits: 1,
    groups: ONE_PER_GROUP,
    session: fake.session,
    slabDepth: 1,
  });
  await pinStarted.promise;
  // With one commit permit, the second group's add can only start because the
  // first group's pin no longer holds it.
  for (let i = 0; i < 10 && fake.state.adds < 2; i += 1) await tick();
  expect(fake.state.adds).toBe(2);
  releasePin.resolve();
  expect((await writing).every((outcome) => outcome.ok)).toBe(true);
});

it("an abort during a pin is committed, not retryable", async () => {
  const gate = deferred();
  const abort = new AbortController();
  const fake = makeSession({
    pinError: () => (abort.signal.aborted ? new Error("aborted") : undefined),
    pinGate: () => gate.promise,
  });
  const batch = runUploadBatch([item("a", 10)], {
    commits: 1,
    session: fake.session,
    signal: abort.signal,
    slabDepth: 1,
  });
  await tick();
  abort.abort();
  gate.resolve();
  const [outcome] = await batch;
  expect(outcome).toMatchObject({ committed: true, ok: false });
});

it("a cleanup throw turns an upload into a committed failure", async () => {
  const fake = makeSession({ cleanupFails: true });
  const outcomes = await runUploadBatch([item("a", 10)], {
    commits: 1,
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes[0]).toMatchObject({
    acknowledgedObjectIds: ["obj-1-0"],
    committed: true,
    ok: false,
  });
});

it("an item withdrawn mid-group keeps its bytes out of the commit", async () => {
  const fake = makeSession();
  const abort = new AbortController();
  const session = {
    ...fake.session,
    uploadPacked: (
      options: {
        onShardUploaded?: (shard: ShardReport) => void;
      } = {},
    ) => {
      const handle = fake.session.uploadPacked(options);
      return {
        ...handle,
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          const bytes = await handle.add(stream);
          // The withdrawal lands after `live` was computed but before the
          // second item's add, which is the window the loop must re-check.
          abort.abort();
          return bytes;
        },
      };
    },
  };
  const outcomes = await runUploadBatch(
    [item("a", 10), item("b", 20, { signal: abort.signal })],
    { commits: 1, session, slabDepth: 1 },
  );
  expect(outcomes[0]).toMatchObject({ ok: true });
  expect(outcomes[1]).toEqual({ cancelled: true, ok: false });
  expect(fake.state.adds).toBe(1);
});

it("an aborted item is never added and reads as cancelled", async () => {
  const fake = makeSession();
  const abort = new AbortController();
  abort.abort();
  const outcomes = await runUploadBatch(
    [item("gone", 10, { signal: abort.signal }), item("a", 10)],
    { commits: 1, session: fake.session, slabDepth: 1 },
  );
  expect(outcomes).toEqual([
    { cancelled: true, ok: false },
    { objectId: "obj-1-0", ok: true },
  ]);
  expect(fake.state.adds).toBe(1);
});

it("keeps input order when some items fail", async () => {
  const fake = makeSession({ shortAdd: true });
  const outcomes = await runUploadBatch(
    [
      item("first", 10),
      item("broken", 10, {
        open: () => {
          throw new Error("cannot read broken");
        },
      }),
      item("third", 10),
    ],
    {
      commits: 1,
      groups: { maxBytes: 1, maxItems: 1 },
      session: fake.session,
      slabDepth: 1,
    },
  );
  expect(outcomes.map((outcome) => (outcome.ok ? "ok" : "failed"))).toEqual([
    "failed",
    "failed",
    "ok",
  ]);
  expect(outcomes[0]).toMatchObject({ committed: false, retryable: true });
});

it("frees every object once and leaves the consumed handle alone", async () => {
  const fake = makeSession();
  await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 2,
    groups: { maxBytes: SLAB_BYTES, maxItems: 10 },
    session: fake.session,
    slabDepth: 1,
  });
  expect(fake.state.freedHandles).toBe(0);
  expect(fake.objects.map((object) => object.freed)).toEqual([1, 1]);
});

it("reports progress per commit and ignores a repeated shard", async () => {
  const fake = makeSession();
  const seen: {
    encodedBytesTotal: number;
    encodedBytesUploaded: number;
    items: readonly string[];
    slabsSent: number;
  }[] = [];
  const session = {
    ...fake.session,
    uploadPacked: (
      options: {
        onShardUploaded?: (shard: ShardReport) => void;
      } = {},
    ) => {
      const handle = fake.session.uploadPacked(options);
      const report = options.onShardUploaded;
      return {
        ...handle,
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          const bytes = await handle.add(stream);
          report?.({ shardIndex: 0, shardSize: 4, slabIndex: 0 });
          report?.({ shardIndex: 0, shardSize: 4, slabIndex: 0 });
          report?.({ shardIndex: 1, shardSize: 4, slabIndex: 0 });
          return bytes;
        },
      };
    },
  };
  await runUploadBatch([item("a", 10), item("b", 20)], {
    commits: 1,
    onProgress: (progress) => seen.push(progress),
    session,
    slabDepth: 1,
  });
  expect(seen[0]).toMatchObject({
    encodedBytesUploaded: 0,
    items: ["a", "b"],
    slabsSent: 0,
  });
  expect(seen.at(-1)).toMatchObject({
    encodedBytesTotal: SLAB_BYTES,
    encodedBytesUploaded: 8,
    slabs: 1,
    slabsSent: 0,
  });
});

it("progress counts only the items still in the commit", async () => {
  const fake = makeSession();
  const aborted = new AbortController();
  aborted.abort();
  const seen: {
    encodedBytesTotal: number;
    items: readonly string[];
  }[] = [];
  const session = {
    ...fake.session,
    uploadPacked: (
      options: {
        onShardUploaded?: (shard: ShardReport) => void;
      } = {},
    ) => {
      const handle = fake.session.uploadPacked(options);
      const report = options.onShardUploaded;
      return {
        ...handle,
        async add(stream: ReadableStream<Uint8Array>): Promise<number> {
          const bytes = await handle.add(stream);
          report?.({ shardIndex: 0, shardSize: 4, slabIndex: 0 });
          return bytes;
        },
      };
    },
  };
  const outcomes = await runUploadBatch(
    [item("a", 10, { signal: aborted.signal }), item("b", 20)],
    {
      commits: 1,
      onProgress: (progress) => seen.push(progress),
      session,
      slabDepth: 1,
    },
  );
  expect(outcomes[0]).toMatchObject({ cancelled: true });
  expect(outcomes[1]).toMatchObject({ ok: true });
  // The cancelled item is neither named nor counted in the bar.
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.at(-1)?.items).toEqual(["b"]);
  expect(seen.at(-1)?.encodedBytesTotal).toBe(SLAB_BYTES);
});

it("a throwing progress listener does not fail the batch", async () => {
  const fake = makeSession();
  const outcomes = await runUploadBatch([item("a", 10)], {
    commits: 1,
    onProgress: () => {
      throw new Error("listener broke");
    },
    session: fake.session,
    slabDepth: 1,
  });
  expect(outcomes).toEqual([{ objectId: "obj-1-0", ok: true }]);
});

it("refuses an argument that makes every outcome meaningless", async () => {
  const fake = makeSession();
  const items = [item("a", 10)];
  await expect(
    runUploadBatch(items, { commits: 0, session: fake.session, slabDepth: 1 }),
  ).rejects.toThrow("commits must be a positive integer");
  await expect(
    runUploadBatch(items, { commits: 1, session: fake.session, slabDepth: 0 }),
  ).rejects.toThrow("slabDepth must be a positive integer");
  await expect(
    runUploadBatch(items, {
      commits: 1,
      groups: { maxBytes: 0, maxItems: 1 },
      session: fake.session,
      slabDepth: 1,
    }),
  ).rejects.toThrow("maxBytes must be a positive integer");
});
