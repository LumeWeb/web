/** A peer that fails to load keeps its own error instead of an install instruction. */
import { expect, it, vi } from "vitest";
import { importPeer } from "../../src/testing/peer.js";
import { createSiaBrowserTest } from "../../src/vitest-browser.js";

const app = {
  description: "Browser fixture",
  id: "a".repeat(64),
  name: "Browser",
  serviceUrl: "https://example.invalid",
};

vi.mock("msw/browser", () => {
  throw new Error("Cannot find package 'msw'");
});

const siaTest = createSiaBrowserTest({ app });

siaTest.fails("surfaces a peer that fails to load", ({ sia }) => {
  void sia;
});

it("does not report a load failure as a missing install", async () => {
  const thrown = await importPeer("msw", () => import("msw/browser")).catch(
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).not.toContain("optional peer");
});
