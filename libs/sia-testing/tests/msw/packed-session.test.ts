/** MSW and the loopback listener must answer a packed session the same way. */
import { expect, it } from "vitest";
import { setupServer } from "msw/node";
import { createMockPackedSdk } from "../../src/client.js";
import { createMockSia } from "../../src/testing/mock.js";
import { createMockHandlers } from "../../src/testing/msw.js";

const app = {
  description: "Packed MSW",
  id: "a".repeat(64),
  name: "Packed MSW",
  serviceUrl: "https://example.invalid",
};

function source(bytes: number[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.from(bytes));
      controller.close();
    },
  });
}

it("an MSW endpoint answers a packed session end to end", async () => {
  const mock = createMockSia();
  try {
    await mock.run({ app }, async (run) => {
      const endpoint = createMockHandlers(mock, {
        baseUrl: "https://packed.example.invalid/",
      });
      const server = setupServer(...endpoint.handlers);
      server.listen({ onUnhandledRequest: "error" });
      const actor = mock.actor("msw writer");
      const connection = endpoint.connection({
        access: run.ownerAccess,
        as: actor,
      });
      const sdk = createMockPackedSdk(connection, connection.credential, {
        maxBytes: 16,
        maxObjects: 2,
        platform: "browser",
      });
      try {
        expect((await sdk.account()).app.id).toBe(app.id);
        const upload = sdk.uploadPacked();
        expect(await upload.add(source([1, 2]))).toBe(2);
        const [object] = await upload.finalize();
        await sdk.pinObject(object!);
        expect((await sdk.object(object!.id())).size()).toBe(2);
        await sdk.deleteObject(object!.id());
        await expect(sdk.object(object!.id())).rejects.toMatchObject({
          code: "not-found",
        });
      } finally {
        await sdk.close();
        server.close();
      }
    });
  } finally {
    await mock.close();
  }
});
