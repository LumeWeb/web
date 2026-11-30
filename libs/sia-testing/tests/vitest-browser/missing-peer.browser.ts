/** A project without msw gets the peer name, not a module-resolution stack. */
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

siaTest.fails(
  "forces the missing peer error through the factory",
  ({ sia }) => {
    void sia;
  },
);

it("names the missing msw peer", async () => {
  await expect(importPeer("msw", () => import("msw/browser"))).rejects.toThrow(
    /optional peer "msw"/,
  );
});
