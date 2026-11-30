import { expect, it } from "vitest";
import { bytesFixture, createMockSia, type PackedSdk } from "../../src/mock.js";

const app = {
  description: "Destination reads",
  id: "b".repeat(64),
  name: "Reads",
  serviceUrl: "https://example.invalid",
};
const source = (...bytes: number[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Uint8Array.from(bytes));
      c.close();
    },
  });
async function uploadPacked(
  sdk: PackedSdk<"browser">,
  bytes: number[],
  metadata?: Uint8Array,
) {
  const packed = sdk.uploadPacked({ dataShards: 1, parityShards: 1 });
  await packed.add(source(...bytes));
  const objects = await packed.finalize();
  if (metadata) {
    objects[0]!.updateMetadata(metadata);
    await sdk.updateObjectMetadata(objects[0]!);
  }
  await sdk.pinObject(objects[0]!);
  return objects[0]!;
}

it("objectEventSummaries pages account objects with opaque metadata and stable cursors", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("writer"),
        maxBytes: 16,
        maxObjects: 4,
        platform: "browser",
      });
      const first = await uploadPacked(sdk, [1, 2, 3], Uint8Array.of(7));
      const second = await uploadPacked(sdk, [4, 5]);
      const all = await sdk.objectEventSummaries(null, 10);
      expect(all.map((event) => event.id).sort()).toEqual(
        [first.id(), second.id()].sort(),
      );
      const firstEvent = all.find((event) => event.id === first.id())!;
      expect(firstEvent.deleted).toBe(false);
      expect(firstEvent.object!.metadata).toEqual(Uint8Array.of(7));
      expect(firstEvent.object!.size).toBe(3);
      expect(firstEvent.updatedAt).toBeInstanceOf(Date);
      // Two objects share one clock tick, so the id tie-break orders pages.
      const page = await sdk.objectEventSummaries(null, 1);
      expect(page).toHaveLength(1);
      const rest = await sdk.objectEventSummaries(
        { after: page[0]!.updatedAt, id: page[0]!.id },
        10,
      );
      expect(rest).toHaveLength(1);
      expect([...page, ...rest].map((event) => event.id).sort()).toEqual(
        [first.id(), second.id()].sort(),
      );
      // Summary metadata is a copy; mutating it cannot corrupt the stored object.
      firstEvent.object!.metadata[0] = 99;
      expect(
        (await sdk.objectEventSummaries(null, 10)).find(
          (event) => event.id === first.id(),
        )!.object!.metadata[0],
      ).toBe(7);
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("deletes surface as deleted events and refuse further reads", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("writer"),
        maxBytes: 16,
        maxObjects: 4,
        platform: "browser",
      });
      const object = await uploadPacked(sdk, [1, 2, 3]);
      const view = await sdk.object(object.id());
      expect(view.id()).toBe(object.id());
      expect(view.size()).toBe(3);
      await sdk.deleteObject(object.id());
      const events = await sdk.objectEventSummaries(null, 10);
      expect(events).toHaveLength(1);
      expect(events[0]!.deleted).toBe(true);
      expect(events[0]!.object).toBeUndefined();
      await expect(sdk.object(object.id())).rejects.toMatchObject({
        code: "not-found",
      });
      await expect(sdk.deleteObject(object.id())).rejects.toMatchObject({
        code: "not-found",
      });
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("packed deletes join the mutation fault controls", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("writer");
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: actor,
        maxBytes: 16,
        maxObjects: 4,
        platform: "browser",
      });
      const object = await uploadPacked(sdk, [1, 2, 3]);
      const hold = mock.mutationFaults.hold({
        actor,
        operation: "delete",
        stage: "beforeCommit",
      });
      const deleting = sdk.deleteObject(object.id()).then(
        () => "deleted" as const,
        () => "failed" as const,
      );
      await hold.started();
      expect(
        await Promise.race([
          deleting.then(() => "settled" as const),
          new Promise((resolve) => setTimeout(() => resolve("held"), 50)),
        ]),
      ).toBe("held");
      hold.release();
      expect(await deleting).toBe("deleted");
      const events = await sdk.objectEventSummaries(null, 10);
      expect(events.find((event) => event.id === object.id())!.deleted).toBe(
        true,
      );
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("account and app key describe the run application", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("writer"),
        maxBytes: 16,
        maxObjects: 4,
        platform: "browser",
      });
      const account = await sdk.account();
      expect(account.app.id).toBe(app.id);
      expect(account.app.name).toBe(app.name);
      expect(account.accountKey).toBe(run.id);
      expect(account.ready).toBe(true);
      expect(account.maxPinnedData).toBeGreaterThan(0);
      expect(account.remainingStorage).toBe(
        account.maxPinnedData - account.pinnedData,
      );
      expect(sdk.appKey().publicKey()).toMatch(/^ed25519:[0-9a-f]+$/);
      expect(sdk.appKey().publicKey()).toBe(sdk.appKey().publicKey());
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("reads cover objects written outside the packed session", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("writer"),
        maxBytes: 16,
        maxObjects: 4,
        platform: "browser",
      });
      const file = await bytesFixture({ bytes: Uint8Array.of(9), name: "doc" });
      const managed = await run.objects.upload({
        file,
        metadata: Uint8Array.of(5),
      });
      const events = await sdk.objectEventSummaries(null, 10);
      expect(events.map((event) => event.id)).toContain(managed.id);
      const managedEvent = events.find((event) => event.id === managed.id)!;
      expect(managedEvent.object!.metadata).toEqual(Uint8Array.of(5));
      expect(managedEvent.object!.size).toBe(1);
      const view = await sdk.object(managed.id);
      expect(view.metadata()).toEqual(Uint8Array.of(5));
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});
