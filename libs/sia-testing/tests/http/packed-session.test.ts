/** One run, two sessions: the connection must answer exactly what the direct session answers. */
import { expect, it } from "vitest";
import { createMockPackedSdk } from "../../src/client.js";
import { bytesFixture, createMockSia } from "../../src/testing/mock.js";
import { PackedFinalizeError } from "../../src/testing/packed.js";
import { startMockServer } from "../../src/testing/http.js";

const app = {
  description: "Packed transport",
  id: "a".repeat(64),
  name: "Packed transport",
  serviceUrl: "https://example.invalid",
};
const allowances = {
  maxBytes: 16,
  maxObjects: 2,
  platform: "browser",
} as const;

function describeEvent(value: {
  deleted: boolean;
  id: string;
  object: undefined | { metadata: Uint8Array; size: number };
  updatedAt: Date;
}) {
  return {
    deleted: value.deleted,
    id: value.id,
    object:
      value.object === undefined
        ? undefined
        : {
            metadata: [...value.object.metadata],
            size: value.object.size,
          },
    updatedAt: value.updatedAt.toISOString(),
  };
}
function describeView(view: {
  createdAt(): Date;
  id(): string;
  metadata(): Uint8Array;
  size(): number;
  updatedAt(): Date;
}) {
  return {
    createdAt: view.createdAt().toISOString(),
    id: view.id(),
    metadata: [...view.metadata()],
    size: view.size(),
    updatedAt: view.updatedAt().toISOString(),
  };
}

function source(bytes: number[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from(bytes));
      controller.close();
    },
  });
}

it("a connection answers the same reads, deletes and finalize results as direct access", async () => {
  const mock = createMockSia({ clock: { start: "2026-01-01T00:00:00Z" } });
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("shared writer");
      const before = await bytesFixture({
        bytes: Uint8Array.of(9, 9),
        name: "before",
      });
      const existing = await run.objects.upload({
        file: before,
        metadata: Uint8Array.of(4),
        name: before.name,
      });
      const direct = mock.packedSdk({
        access: run.ownerAccess,
        as: actor,
        ...allowances,
      });
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const wired = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        expect(await wired.account()).toEqual(await direct.account());
        expect(wired.appKey().publicKey()).toBe(direct.appKey().publicKey());
        expect(describeView(await wired.object(existing.id))).toEqual(
          describeView(await direct.object(existing.id)),
        );

        const directUpload = direct.uploadPacked();
        await directUpload.add(source([1, 2, 3]));
        const wiredUpload = wired.uploadPacked();
        await wiredUpload.add(source([4, 5]));
        const [directObject] = await directUpload.finalize();
        const [wiredObject] = await wiredUpload.finalize();
        // The finalize reply carries the object summary, not just its id.
        expect(wiredObject!.size()).toBe(2);
        expect(wiredObject!.metadata()).toEqual(new Uint8Array());
        expect(wiredObject!.createdAt()).toBeInstanceOf(Date);
        expect(wiredObject!.updatedAt()).toBeInstanceOf(Date);
        // No options means the SDK defaults: 10 data shards, 20 parity.
        expect(wiredObject!.encodedSize()).toBe(30 * 4_194_304);
        expect(wiredObject!.slabs()).toHaveLength(1);
        // An unpinned packed write stays out of reads on both surfaces.
        await expect(wired.object(wiredObject!.id())).rejects.toMatchObject({
          code: "not-found",
        });
        await direct.pinObject(directObject!);
        await wired.pinObject(wiredObject!);
        // Both surfaces describe the object the direct session wrote.
        expect(describeView(await wired.object(directObject!.id()))).toEqual(
          describeView(await direct.object(directObject!.id())),
        );

        const page = await direct.objectEventSummaries(null, 2);
        expect(
          (await wired.objectEventSummaries(null, 2)).map(describeEvent),
        ).toEqual(page.map(describeEvent));
        const cursor = { after: page[0]!.updatedAt, id: page[0]!.id };
        expect(
          (await wired.objectEventSummaries(cursor, 10)).map(describeEvent),
        ).toEqual(
          (await direct.objectEventSummaries(cursor, 10)).map(describeEvent),
        );

        wiredObject!.updateMetadata(Uint8Array.of(7, 8));
        await wired.updateObjectMetadata(wiredObject!);
        expect(describeView(await wired.object(wiredObject!.id()))).toEqual(
          describeView(await direct.object(wiredObject!.id())),
        );
        expect((await wired.object(wiredObject!.id())).metadata()).toEqual(
          Uint8Array.of(7, 8),
        );

        await wired.deleteObject(existing.id);
        await expect(direct.object(existing.id)).rejects.toMatchObject({
          code: "not-found",
        });
        await expect(wired.object(existing.id)).rejects.toMatchObject({
          code: "not-found",
        });
        await expect(wired.deleteObject(existing.id)).rejects.toMatchObject({
          code: "not-found",
        });
        expect(
          (await wired.objectEventSummaries(null, 10)).map(describeEvent),
        ).toEqual(
          (await direct.objectEventSummaries(null, 10)).map(describeEvent),
        );
      } finally {
        await wired.close();
        await direct.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a finalize failure mid-run reports only the objects acknowledged before it", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("partial writer");
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        const upload = sdk.uploadPacked();
        await upload.add(source([1]));
        await upload.add(source([2]));
        // One hold per result lets the first commit and the second fail.
        const first = mock.mutationFaults.hold({
          actor,
          operation: "packed-finalize",
          stage: "beforeCommit",
        });
        const second = mock.mutationFaults.hold({
          actor,
          operation: "packed-finalize",
          stage: "beforeCommit",
        });
        const finalizing = upload.finalize();
        await first.started();
        first.release();
        await second.started();
        mock.mutationFaults.fail(
          { actor, operation: "packed-finalize", stage: "beforeCommit" },
          { code: "unavailable", times: 1 },
        );
        second.release();
        const failure: unknown = await finalizing.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(PackedFinalizeError);
        // The wire keeps the code the direct session would have thrown.
        expect((failure as PackedFinalizeError).cause).toMatchObject({
          code: "unavailable",
        });
        const objects = (failure as PackedFinalizeError).objects;
        expect(objects).toHaveLength(1);
        await sdk.pinObject(objects[0]!);
        expect((await sdk.object(objects[0]!.id())).size()).toBe(1);
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("denies packed operations to connections that are not the owner", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.auth.registrationAccess,
        as: mock.actor("registration"),
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        await expect(sdk.account()).rejects.toMatchObject({ code: "denied" });
        await expect(sdk.uploadPacked().add(source([1]))).rejects.toMatchObject(
          { code: "denied" },
        );
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a connection raises the shard callbacks the upload reported", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("shard observer");
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      const shards: { shardIndex: number; slabIndex: number }[] = [];
      try {
        const upload = sdk.uploadPacked({
          dataShards: 1,
          onShardUploaded: (shard) =>
            shards.push({
              shardIndex: shard.shardIndex,
              slabIndex: shard.slabIndex,
            }),
          parityShards: 1,
        });
        await upload.add(source([1, 2, 3]));
        // One data shard and one parity shard, both from the same slab.
        expect(shards).toEqual([
          { shardIndex: 0, slabIndex: 0 },
          { shardIndex: 1, slabIndex: 0 },
        ]);
        await upload.add(source([4]));
        expect(shards).toHaveLength(4);
        // Still inside slab 0, so the add repeats that slab's shards.
        expect(shards[2]).toEqual({ shardIndex: 0, slabIndex: 0 });
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a throwing shard listener neither fails the add nor drops shards", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("shard thrower");
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      let raised = 0;
      try {
        const upload = sdk.uploadPacked({
          dataShards: 1,
          onShardUploaded: () => {
            raised += 1;
            throw new Error("listener failed");
          },
          parityShards: 1,
        });
        await expect(upload.add(source([1, 2, 3]))).resolves.toBe(3);
        expect(raised).toBe(2);
        await expect(upload.finalize()).resolves.toHaveLength(1);
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a connection callback sees the add it reports counted", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("shard counter");
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      const lengths: number[] = [];
      try {
        const upload = sdk.uploadPacked({
          dataShards: 1,
          onShardUploaded: () => lengths.push(upload.length()),
          parityShards: 1,
        });
        await upload.add(source([1, 2, 3]));
        await upload.add(source([4]));
        // The direct session counts an add before it reports, so a listener
        // that reads length() sees the bytes it was told about.
        expect(lengths).toEqual([3, 3, 4, 4]);
        expect(upload.length()).toBe(4);
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("freeing a failed connection upload reports cleanup instead of an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const record = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", record);
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: mock.actor("failed writer"),
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        const upload = sdk.uploadPacked();
        await expect(
          upload.add(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(new Error("reader failed"));
              },
            }),
          ),
        ).rejects.toBeInstanceOf(Error);
        upload.free();
        // The cleanup free started is the promise dispose returns, so waiting
        // on it is exact: a sleep long enough on an idle machine is short on a
        // loaded one, and a cleanup that really failed rejects here instead of
        // leaving close to report it.
        await expect(upload.dispose()).resolves.toBeUndefined();
        expect(unhandled).toEqual([]);
        // The failed stream is the add's error, not a cleanup failure.
        await expect(sdk.close()).resolves.toBeUndefined();
      } finally {
        await server.close();
      }
    });
  } finally {
    process.off("unhandledRejection", record);
    await mock.close();
  }
});

it("freeing a healthy connection upload leaves the session clean", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: mock.actor("clean writer"),
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        const upload = sdk.uploadPacked();
        await upload.add(source([1]));
        upload.free();
        // The cancel the free sends must not be aborted by the free itself.
        await expect(upload.dispose()).resolves.toBeUndefined();
        await expect(sdk.close()).resolves.toBeUndefined();
      } finally {
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a connection refuses a shard total above 256 before the upload starts", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: mock.actor("large geometry"),
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      try {
        expect(() =>
          sdk.uploadPacked({ dataShards: 250, parityShards: 7 }),
        ).toThrow(/Unsupported packed configuration/);
        const accepted = sdk.uploadPacked({
          dataShards: 64,
          parityShards: 192,
        });
        accepted.cancel();
      } finally {
        await sdk.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("closing a session keeps the objects it already committed", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const actor = mock.actor("closed writer");
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      const reader = mock.reader({ access: run.ownerAccess, as: actor });
      try {
        const upload = sdk.uploadPacked();
        await upload.add(source([3, 1, 4]));
        const [object] = await upload.finalize();
        await sdk.pinObject(object!);
        await sdk.close();
        await sdk.close();
        expect((await reader.object(object!.id())).sizeBytes).toBe(3);
        await expect(sdk.account()).rejects.toBeInstanceOf(Error);
        await expect(sdk.object(object!.id())).rejects.toBeInstanceOf(Error);
      } finally {
        await reader.close();
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("a foreign or unknown session id answers like a missing one", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: mock.actor("prober"),
      });
      try {
        const url = new URL(
          `${encodeURIComponent(connection.client)}/packed-account`,
          connection.url,
        );
        url.searchParams.set("session", crypto.randomUUID());
        const response = await fetch(url, {
          body: "{}",
          headers: { authorization: `Bearer ${connection.credential.keyHex}` },
          method: "POST",
        });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: "not-found" });
      } finally {
        await server.close();
      }
    });
  } finally {
    await mock.close();
  }
});

it("closing a session releases the allowance it reserved", async () => {
  const mock = createMockSia();
  try {
    await mock.run(
      { app, limits: { maxLogicalUploadBytes: 32 } },
      async (run) => {
        const server = await startMockServer(mock);
        const connection = server.connection({
          access: run.ownerAccess,
          as: mock.actor("allowance"),
        });
        const held = createMockPackedSdk(connection, connection.credential, {
          maxBytes: 16,
          maxObjects: 2,
          platform: "browser",
        });
        const waiting = createMockPackedSdk(connection, connection.credential, {
          maxBytes: 32,
          maxObjects: 2,
          platform: "browser",
        });
        try {
          const first = held.uploadPacked();
          await first.add(source([1]));
          await expect(
            waiting.uploadPacked().add(source([2])),
          ).rejects.toMatchObject({ code: "limit" });
          await held.close();
          const second = waiting.uploadPacked();
          await expect(second.add(source([2]))).resolves.toBe(1);
        } finally {
          await waiting.close();
          await server.close();
        }
      },
    );
  } finally {
    await mock.close();
  }
});

it("closing a client whose endpoint is already gone resolves", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const server = await startMockServer(mock);
      const connection = server.connection({
        access: run.ownerAccess,
        as: mock.actor("late close"),
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        ...allowances,
      });
      const upload = sdk.uploadPacked();
      await upload.add(source([7]));
      await upload.finalize();
      await server.close();
      await expect(sdk.close()).resolves.toBeUndefined();
    });
  } finally {
    await mock.close();
  }
});
