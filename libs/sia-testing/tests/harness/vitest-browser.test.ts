/** Teardown order and peer messages are asserted where no browser is available. */
import { expect, it } from "vitest";
import { importPeer } from "../../src/testing/peer.js";
import {
  assertSerialTest,
  closeEndpointAndMock,
  createSiaBrowserTest,
} from "../../src/vitest-browser.js";

it("closes the endpoint before the mock", async () => {
  const order: string[] = [];
  await closeEndpointAndMock(
    () => {
      order.push("endpoint");
      return Promise.resolve();
    },
    () => {
      order.push("mock");
      return Promise.resolve();
    },
  );
  expect(order).toEqual(["endpoint", "mock"]);
});

it("closes the mock when closing the endpoint rejects", async () => {
  const order: string[] = [];
  const failure = new Error("endpoint-close-failed");
  await expect(
    closeEndpointAndMock(
      () => {
        order.push("endpoint");
        return Promise.reject(failure);
      },
      () => {
        order.push("mock");
        return Promise.resolve();
      },
    ),
  ).rejects.toBe(failure);
  expect(order).toEqual(["endpoint", "mock"]);
});

it("keeps both teardown failures", async () => {
  const first = new Error("endpoint-close-failed");
  const second = new Error("mock-close-failed");
  const thrown = await closeEndpointAndMock(
    () => Promise.reject(first),
    () => Promise.reject(second),
  ).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors).toEqual([first, second]);
});

it("refuses a concurrent test in one file", () => {
  expect(() => assertSerialTest(0)).not.toThrow();
  expect(() => assertSerialTest(1)).toThrow(/one test at a time/);
});

it("refuses to construct outside a browser environment", () => {
  expect(() =>
    createSiaBrowserTest({
      app: {
        description: "Node",
        id: "a".repeat(64),
        name: "Node",
        serviceUrl: "https://example.invalid",
      },
    }),
  ).toThrow(/needs a browser environment/);
});

it("keeps an installed peer's own failure", async () => {
  const failure = Object.assign(new Error("msw failed to start"), {
    code: "ERR_INVALID_ARG_TYPE",
  });
  const thrown = await importPeer("msw", () => Promise.reject(failure)).catch(
    (error: unknown) => error,
  );
  expect(thrown).toBe(failure);
});

it("names the missing optional peer", async () => {
  const missing = await importPeer("msw", () =>
    Promise.reject(
      Object.assign(new Error("Cannot find package 'msw'"), {
        code: "ERR_MODULE_NOT_FOUND",
      }),
    ),
  ).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(Error);
  expect((missing as Error).message).toContain('optional peer "msw"');
  expect(String((missing as Error).cause)).toContain(
    "Cannot find package 'msw'",
  );
});
