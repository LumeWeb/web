/**
 * Drives the batch through the synthetic SDK, so the progress arithmetic is
 * checked against SDK-shaped shard reports instead of a hand-written double.
 *
 * The reports are synthetic: the mock transfers nothing to a host, so this
 * proves the counting, not that a host acknowledged a byte.
 */
import { createMockSia } from "@lumeweb/sia-testing/mock";
import { expect, it } from "vitest";
import {
  type GroupProgress,
  runUploadBatch,
  SLAB_BYTES,
} from "../src/index.ts";

const app = {
  description: "Pool progress",
  id: "a".repeat(64),
  name: "Pool",
  serviceUrl: "https://example.invalid",
};

function file(id: string, size: number) {
  return {
    id,
    open: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(size));
          controller.close();
        },
      }),
    size,
  };
}

it("reports every shard of a commit and ends at the encoded total", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("pool"),
        maxBytes: 16 * 1024 * 1024,
        maxObjects: 4,
        platform: "browser",
      });
      const seen: GroupProgress[] = [];
      const outcomes = await runUploadBatch(
        [file("a", 1024), file("b", 2048)],
        {
          commits: 1,
          onProgress: (progress) => seen.push(progress),
          session: sdk,
          slabDepth: 1,
        },
      );
      expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
      expect(seen[0]).toMatchObject({
        encodedBytesUploaded: 0,
        items: ["a", "b"],
        slabsSent: 0,
      });
      const afterShards = seen.filter(
        (progress) => progress.encodedBytesUploaded > 0,
      );
      // Both adds stay inside slab 0, so its 30 shards arrive in full and the
      // repeat the second add reports is dropped by the shard key.
      expect(afterShards).toHaveLength(30);
      expect(
        seen.every((progress) => progress.slabsSent <= progress.slabs),
      ).toBe(true);
      const last = seen.at(-1)!;
      expect(last.encodedBytesTotal).toBe(SLAB_BYTES);
      expect(last.encodedBytesUploaded).toBe(last.encodedBytesTotal);
      let highest = 0;
      for (const progress of seen) {
        expect(progress.encodedBytesUploaded).toBeGreaterThanOrEqual(highest);
        highest = progress.encodedBytesUploaded;
      }
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("a throwing progress listener leaves the batch succeeding", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("pool"),
        maxBytes: 16 * 1024 * 1024,
        maxObjects: 2,
        platform: "browser",
      });
      const outcomes = await runUploadBatch([file("a", 16)], {
        commits: 1,
        onProgress: () => {
          throw new Error("listener broke");
        },
        session: sdk,
        slabDepth: 1,
      });
      expect(outcomes[0]).toMatchObject({ ok: true });
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});

it("a report names only the group that is uploading", async () => {
  const owner = (id: string) => ({
    free: () => undefined,
    id: () => id,
    updateMetadata: () => undefined,
  });
  let runs = 0;
  const session = {
    pinObject: () => Promise.resolve(),
    updateObjectMetadata: () => Promise.resolve(),
    uploadPacked: (options?: {
      onShardUploaded?: (shard: {
        elapsedMs: number;
        hostKey: string;
        shardIndex: number;
        shardSize: number;
        slabIndex: number;
      }) => void;
    }) => {
      runs += 1;
      const run = runs;
      const accepted: string[] = [];
      return {
        add: async (stream: ReadableStream<Uint8Array>) => {
          const bytes = (await new Response(stream).arrayBuffer()).byteLength;
          accepted.push(`object-${run}-${accepted.length}`);
          options?.onShardUploaded?.({
            elapsedMs: 1,
            hostKey: "host",
            shardIndex: 0,
            shardSize: bytes,
            slabIndex: 0,
          });
          return bytes;
        },
        cancel: () => undefined,
        finalize: () => Promise.resolve(accepted.map(owner)),
        free: () => undefined,
        length: () => accepted.length,
      };
    },
  };
  const owners = new Map<string, Set<string>>();
  const outcomes = await runUploadBatch([file("a", 1024), file("b", 1024)], {
    commits: 1,
    groups: { maxBytes: SLAB_BYTES, maxItems: 1 },
    onProgress: (progress) => {
      for (const id of progress.items) {
        const seen = owners.get(id) ?? new Set<string>();
        for (const other of progress.items) seen.add(other);
        owners.set(id, seen);
      }
    },
    session,
    slabDepth: 1,
  });
  expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, true]);
  expect(runs).toBe(2);
  // Each file hears from its own commit and never from its sibling's.
  expect(owners.get("a")).toEqual(new Set(["a"]));
  expect(owners.get("b")).toEqual(new Set(["b"]));
});
