/** The browser factory owns the worker, the endpoint, and the credential a page needs. */
import { expect } from "vitest";
import {
  createSiaBrowserTest,
  type SiaBrowserRun,
} from "../../src/vitest-browser.js";
const app = {
  description: "Browser fixture",
  id: "a".repeat(64),
  name: "Browser",
  serviceUrl: "https://example.invalid",
};

const siaTest = createSiaBrowserTest({ app, baseUrl: "https://sia.mock/" });

const retained: SiaBrowserRun[] = [];

function header(sia: SiaBrowserRun): { authorization: string } {
  return { authorization: `Bearer ${sia.credential.keyHex}` };
}

siaTest("intercepts a fetch from the page", async ({ sia }) => {
  retained.push(sia);
  expect(sia.url).toBe("https://sia.mock/sia-test/");
  const response = await fetch(
    `${sia.url}${sia.client}/objects?offset=0&limit=1`,
    {
      headers: header(sia),
    },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty("objects");
});

siaTest(
  "intercepts a fetch from a dedicated module worker",
  async ({ sia }) => {
    retained.push(sia);
    const body = `
    self.onmessage = async () => {
      try {
        const response = await fetch(${JSON.stringify(`${sia.url}${sia.client}/objects?offset=0&limit=1`)}, {
          headers: { authorization: "Bearer " + ${JSON.stringify(sia.credential.keyHex)} },
        });
        self.postMessage({ status: response.status, text: await response.text() });
      } catch (error) {
        self.postMessage({ failure: String(error) });
      }
    };`;
    const objectUrl = URL.createObjectURL(
      new Blob([body], { type: "text/javascript" }),
    );
    const worker = new Worker(objectUrl, { type: "module" });
    try {
      const reply = new Promise<{
        failure?: string;
        status?: number;
        text?: string;
      }>((resolve) => {
        worker.onmessage = (event: MessageEvent) =>
          resolve(
            event.data as { failure?: string; status?: number; text?: string },
          );
        worker.postMessage("go");
      });
      const result = await reply;
      expect(result.failure).toBeUndefined();
      expect(result.status).toBe(200);
      expect(JSON.parse(result.text ?? "")).toHaveProperty("objects");
    } finally {
      worker.terminate();
      URL.revokeObjectURL(objectUrl);
    }
  },
);

siaTest("gives each test its own mock and credential", async ({ sia }) => {
  const previous = retained.at(-1)!;
  expect(sia.mock).not.toBe(previous.mock);
  expect(sia.credential.keyHex).not.toBe(previous.credential.keyHex);
  await expect(
    previous.mock.run({ app }, () => Promise.resolve()),
  ).rejects.toThrow();
});

let thrown: SiaBrowserRun | undefined;

siaTest.fails("closes the run after a failed assertion", ({ sia }) => {
  thrown = sia;
  expect("actual-marker").toBe("expected-marker");
});

siaTest("closed the mock after the failed assertion", async () => {
  expect(thrown?.credential.kind).toBeDefined();
  await expect(
    thrown!.mock.run({ app }, () => Promise.resolve()),
  ).rejects.toThrow();
});
