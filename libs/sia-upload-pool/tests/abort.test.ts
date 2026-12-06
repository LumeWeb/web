/**
 * Drives the batch through the synthetic SDK, so the abort path sees a port
 * that rejects a finalize on a handle the abort already cancelled.
 *
 * The reports are synthetic; nothing here proves a host or indexer saw a byte.
 */
import { createMockSia } from "@lumeweb/sia-testing/mock";
import { expect, it } from "vitest";
import { runUploadBatch } from "../src/index.ts";

const app = {
  description: "Pool abort",
  id: "a".repeat(64),
  name: "Pool",
  serviceUrl: "https://example.invalid",
};

function file(
  id: string,
  size: number,
  open?: () => ReadableStream<Uint8Array>,
) {
  return {
    id,
    open:
      open ??
      (() =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(size));
            controller.close();
          },
        })),
    size,
  };
}

it("a batch aborted during an add cancels the items it staged", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const sdk = mock.packedSdk({
        access: run.ownerAccess,
        as: mock.actor("abort"),
        maxBytes: 16 * 1024 * 1024,
        maxObjects: 4,
        platform: "browser",
      });
      const abort = new AbortController();
      const outcomes = await runUploadBatch(
        [
          file("a", 1024),
          file(
            "b",
            2048,
            () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  abort.abort();
                  controller.enqueue(new Uint8Array(2048));
                  controller.close();
                },
              }),
          ),
        ],
        {
          commits: 1,
          session: sdk,
          signal: abort.signal,
          slabDepth: 1,
        },
      );
      // The abort cancelled the handle, so the staged item was never committed.
      expect(outcomes[0]).toEqual({ cancelled: true, ok: false });
      expect(outcomes[1]?.ok).toBe(false);
      await sdk.close();
    });
  } finally {
    await mock.close();
  }
});
