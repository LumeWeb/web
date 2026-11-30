# Sia testing

Test Sia application behavior without a server. A managed run owns the synthetic fixture objects and sharing keys, and your application code receives restricted ports instead of fixture or publication controls.

## Write a Vitest test

Install `@lumeweb/sia-testing` and Vitest as development dependencies. Save this as `sia.test.ts` and run `pnpm exec vitest run sia.test.ts --environment node`:

```ts recipe=ordinary
import { expect, test } from "vitest";
import { bytesFixture, type ReadPort } from "@lumeweb/sia-testing/mock";
import { withSiaRun } from "@lumeweb/sia-testing/node";

async function applicationSize(reader: ReadPort, id: string) {
  return (await reader.object(id)).sizeBytes;
}

test("the recipient reads a managed fixture", async ({ signal }) => {
  const result = await withSiaRun(
    {
      backend: {
        kind: "mock",
        app: {
          id: "a".repeat(64),
          name: "Document tests",
          description: "Synthetic document fixtures",
          serviceUrl: "https://example.invalid",
        },
      },
      signal,
    },
    async (run) => {
      const file = await bytesFixture({ name: "document", bytes: Uint8Array.of(1, 2) });
      const object = await run.objects.upload({ file, metadata: new Uint8Array() });
      const share = await run.shares.create({ objects: [object] });
      const reader = run.mock.reader({ access: share.access, as: run.mock.actor("recipient") });
      try {
        return await applicationSize(reader, object.id);
      } finally {
        await reader.close();
      }
    },
  );
  expect(result.value).toBe(2);
  expect(result.summary.cleanup).toBe("clean");
});
```

The test driver owns the fixtures. `run.objects.upload` uploads and pins before returning. An application's `ApplicationPort.upload` stages bytes until the application calls `pin`, and publication is a separate driver action. The optional upload `name` defaults to the snapshotted `TestFile.name` label; it does not set an application filename. Metadata stays required and is passed through as opaque bytes, so the empty metadata above is intentional rather than a usable file record for every application.

These synthetic ports do not replace the full storage SDK or model native packed finalization. A separate direct `mock.packedSdk` surface consumes bounded streams through SDK 0.2-shaped packed calls; [the packed simulation contract](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md#direct-sdk-shaped-packed-simulation) covers platform signatures, partial results and its non-cryptographic `seal` behavior. The same session answers the SDK 0.2 read primitives (`account`, `object`, `objectEventSummaries`, `deleteObject`, `appKey().publicKey()`) over the run's whole object store; [the object read contract](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md#object-reads-from-a-packed-session) covers the cursor rule and its opaque-metadata boundary. `createMockPackedSdk` from `/client` returns that same `PackedSdk` shape over an owner connection, so code that only holds a connection can drive a real packed session; [the connection contract](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md#a-packed-session-over-a-connection) covers its allowances, denials and cleanup. For individual SDK 0.2 uploads, `mock.uploadSdk` accepts `MockPinnedObject` handles; [the direct upload contract](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md#direct-sdk-02-upload-simulation) covers those.

`fileFixture(path)` from `/node` streams a local file and records its digest, so an upload rejects changed bytes. Files are limited to 16 MiB. Mock runs default to 8 object reservations, 8 share reservations, and 16 MiB of logical uploads, and deletion does not refund those allowances.

Applications can edit mock shares only through explicit per-share grants. `run.shares.grant` binds an actor, label, and permitted operations; install the handle with `shareGrants` on `mock.application` or an endpoint connection. `ApplicationPort.shares` lists granted targets, inspects lifecycle and membership, and supports Add, Remove, and End. End withdraws sharing without deleting owned payloads. [Share grant contracts](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md#edit-an-explicitly-granted-share) describe the deadlines, cancellation, and cleanup.

## Choose an entry

| Entry             | Use it for                                                               |
| ----------------- | ------------------------------------------------------------------------ |
| `/mock`           | Portable byte fixtures, direct application ports, and driver controls    |
| `/node`           | Owned callback runs, local files, and explicitly consented live profiles |
| `/vitest`         | Native Vitest fixtures with a portable mock run per using test           |
| `/client`         | Fetch-backed application ports and mock sign-in                          |
| `/http`           | An optional owned loopback listener over a mock                          |
| `/msw`            | An optional interceptor at an explicit base URL over a mock              |
| `/vitest-browser` | Vitest browser fixtures that put the mock behind the page's `fetch`      |

No Vitest plugin is required, and MSW and Vitest are optional peers. Portable mock and client imports contain no Node, test-runner, or storage SDK runtime. HTTP and MSW speak a synthetic fixture protocol, not native Indexd. The package does not deploy services or fund accounts.

## Select a simulated DOM environment

The tests on this page also run with `--environment jsdom` or `--environment happy-dom` instead of `--environment node`. Install `jsdom` or `happy-dom` yourself as a development dependency when you choose that environment, and install the optional `msw` peer for MSW-backed Fetch tests. No package plugin or global shims are needed.

These environments simulate a DOM inside Node; they are not Vitest browser providers. Compare opaque metadata by byte contents, as in the publication recipe, because typed arrays can come from different realms.

## Use the Vitest factory for direct controls

Save this complete recipe in its own test file. Each test, including concurrent tests, gets a separate mock and run.

```ts recipe=fixture
import { expect } from "vitest";
import { bytesFixture } from "@lumeweb/sia-testing/mock";
import { createSiaTest } from "@lumeweb/sia-testing/vitest";

const siaTest = createSiaTest({
  backend: {
    kind: "mock",
    app: {
      id: "b".repeat(64),
      name: "Fixture tests",
      description: "Isolated application fixtures",
      serviceUrl: "https://example.invalid",
    },
  },
});

for (const label of ["left", "right"]) {
  siaTest.concurrent(`isolates ${label}'s objects`, async ({ sia }) => {
    const file = await bytesFixture({ name: label, bytes: Uint8Array.of(3) });
    const object = await sia.objects.upload({ file, metadata: new Uint8Array() });
    const actor = sia.mock.actor(label);
    const reader = sia.mock.reader({ access: sia.ownerAccess, as: actor });
    try {
      const hold = sia.mock.faults.hold({ actor, operation: "objects" });
      const reading = reader.objects({ offset: 0, limit: 10 });
      await hold.started();
      hold.release();
      expect((await reading).objects.map((item) => item.id)).toEqual([object.id]);
    } finally {
      await reader.close();
    }
  });
}
```

The factory combines the runner cancellation signal with the optional external `signal`. An already-aborted signal prevents setup, and sharing an external signal cancels every test that uses it. `onTestFinished` closes the mock after a failure or timeout, including a failed dependent teardown, and `finally` also closes it after a dynamic skip. Repeated cleanup shares one promise. Run cleanup closes retained ports before deleting fixture state, including after assertion failures.

Caller-created controllers can cancel individual reads without closing the reader or run. The packed Vitest checks cover the current-global `AbortController` in Node, jsdom, and happy-dom, plus `window.AbortController` in both DOM environments, through direct readers and MSW-backed Fetch readers. In the tested versions, those DOM environments expose the same constructors through `globalThis` and `window`; these checks do not establish compatibility between Node signals and a separately created jsdom window's signal implementation.

Cancellation cannot force an unrelated user promise to settle, so await your work and make callbacks cooperate with cancellation. Application and owner-share ports cancel and join their pending calls on close. For both direct and fetch-backed readers, `close()` aborts requests without waiting for those calls to settle. Close a fetch application client in `finally` to join its local upload collector, because backend teardown cannot synchronously stop collection in a remote client.

## Test in a browser

`createSiaBrowserTest` from `/vitest-browser` puts the mock behind the page's own `fetch`. It builds the mock with `createMockSia`, the endpoint with `createMockHandlers`, and hands your app the endpoint URL, the client path segment it answers on, and the credential that `endpoint.connection({ access, as })` mints. One `setupWorker` serves the whole test file, because a browser keeps one service-worker registration per origin; each test still gets a fresh mock and a fresh endpoint. Teardown closes the endpoint, then the mock, and runs when the test body, an assertion, or a dependent fixture throws.

Serve MSW's worker script from your browser config. MSW 2, the peer this package declares, keeps it inside the package: resolve `msw/mockServiceWorker.js` and answer `/mockServiceWorker.js` with it.

```ts
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const worker = readFileSync(createRequire(import.meta.url).resolve("msw/mockServiceWorker.js"), "utf8");

export default defineConfig({
  plugins: [
    {
      name: "msw-worker",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url?.split("?")[0] !== "/mockServiceWorker.js") return next();
          response.setHeader("content-type", "text/javascript");
          response.end(worker);
        });
      },
    },
  ],
  test: {
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
```

On MSW 3 the `msw/vite` plugin serves that file itself, so the middleware goes away:

```ts
import { msw } from "msw/vite";

export default defineConfig({
  plugins: [msw({ mode: "worker-only" })],
});
```

`sia.url` is `${baseUrl}sia-test/`, `sia.client` is the path segment the endpoint answers on, and `sia.credential` is the bearer it accepts:

```ts
import { expect } from "vitest";
import { createSiaBrowserTest } from "@lumeweb/sia-testing/vitest-browser";

const siaTest = createSiaBrowserTest({
  app: {
    description: "Browser tests",
    id: "a".repeat(64),
    name: "Browser",
    serviceUrl: "https://example.invalid",
  },
});

siaTest("lists objects through the page endpoint", async ({ sia }) => {
  const response = await fetch(`${sia.url}${sia.client}/objects?offset=0&limit=1`, { headers: { authorization: `Bearer ${sia.credential.keyHex}` } });
  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty("objects");
});
```

`access` and `as` default to `run.ownerAccess` and `mock.actor("browser")`. Pass a `BrowserAccess` or `ActorRef`, or a function of the fresh run such as `access: ({ run }) => run.auth.registrationAccess`, when the connection needs another one. `baseUrl` defaults to `https://sia.mock/`. `limits` and `options` go to `createMockSia`, and `workerOptions` goes to `setupWorker().start()`, which already sets `onUnhandledRequest: "bypass"`.

Outside a browser, `createSiaBrowserTest` throws at construction, so Node tests keep using `createSiaTest` from `/vitest`. MSW and Vitest stay optional peers: the entry imports each one when it runs and names the missing peer in the error.

Playwright tests compose the public `/node` `withSiaRun` with `/http` `startMockServer` through `test.extend`. There is no Playwright entry point in this package.

Create contexts with your own context options, base URL, proxy, service-worker settings, and empty storage state. Obtain credentials from `endpoint.connection({ access, as })` and install them before navigation. Close contexts before the endpoint, and the endpoint before `withSiaRun` returns, using nested `try/finally` blocks so a partial setup failure still cleans up. The portable Vitest fixture owns no browser contexts or navigation.

Node tests that need `backend.payloadStorage: { kind: "temporary-files", limits }` keep using `/node` `withSiaRun` inside a native Vitest fixture or callback. That storage mode supports direct Node calls only and rejects HTTP and browser use. `createSiaTest` accepts portable `MockOptions` and has no payload-storage option.

## Publish application writes

Construct a manual clock before calling `advanceTime`. Pinning does not publish an event; the driver controls when a staged application write becomes visible in the feed.

```ts recipe=publication
import { expect, test } from "vitest";
import { bytesFixture, createMockSia } from "@lumeweb/sia-testing/mock";

test("publishes a pinned application object explicitly", async ({ signal }) => {
  const mock = createMockSia({ clock: { start: "2026-01-01T00:00:00Z" } });
  try {
    await mock.run(
      {
        app: {
          id: "c".repeat(64),
          name: "Publication tests",
          description: "Staged application uploads",
          serviceUrl: "https://example.invalid",
        },
        signal,
      },
      async (run) => {
        const writer = mock.application({ access: run.ownerAccess, as: mock.actor("uploader") });
        try {
          const file = await bytesFixture({ name: "document", bytes: Uint8Array.of(4) });
          const pending = await writer.upload({ file, metadata: new Uint8Array() });
          expect(await writer.inspect(pending)).toBe("uploaded");
          const selected = new TextEncoder().encode('{"name":"chosen-at-pin"}');
          await writer.pin(pending, { metadata: selected });
          const reader = mock.reader({ access: run.ownerAccess, as: mock.actor("owner-reader") });
          try {
            expect([...(await reader.object(pending.id)).metadata]).toEqual([...selected]);
          } finally {
            await reader.close();
          }
          expect(await writer.inspect(pending)).toBe("pinned");
          expect((await writer.events({ cursor: null, limit: 10 })).events).toEqual([]);
          mock.advanceTime(1000);
          await mock.publish({ access: run.ownerAccess });
          expect((await writer.events({ cursor: null, limit: 10 })).events).toEqual([expect.objectContaining({ id: pending.id, deleted: false })]);
        } finally {
          await writer.close();
        }
      },
    );
  } finally {
    await mock.close();
  }
});
```

`pin(object, { metadata })` snapshots up to 1024 opaque bytes at invocation. Upload metadata remains required. Omitted or explicit `undefined` metadata preserves the last committed value; an empty `Uint8Array` clears it. Successful repins replace metadata at the same effect as pin membership. Failure or cancellation before commit leaves the prior value unchanged, and losing a reply after commit keeps the replacement. Reads return detached copies. Concurrent pins follow actual commit order, and `inspect` reports membership only, not which metadata update won. Events need explicit publication. This option is mock-only and adds no native storage capability.

Handles and actors grant authority by their original reference, not by copied fields or equal labels. Recipient reads check current attachments and keys. Revocation blocks fresh reads but cannot erase downloaded plaintext. The package provides no automatic retries and no idempotency guarantee.

A lost acknowledgement can follow a committed effect. Reconcile with `inspect` rather than a blind retry. For a share Add, Remove, or End, use explicit `shares.inspect` under a still-valid grant; inspection reports current state, not which request committed. Publication stays explicit after reconciliation.

A lost upload acknowledgement can leave no application handle. Staged bytes and committed charges remain run-owned until cleanup, and no inspection, ID, receipt or fresh client can recover the handle. Upload never pins or publishes implicitly, so another explicit upload is another attempt.

[Mock application contracts](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/mock-contracts.md) covers pagination, lost replies, diagnostics, and transport upload limits. [Live runs](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/live-runs.md) and [live authentication](https://github.com/LumeWeb/web/blob/develop/libs/sia-testing/docs/live-auth.md) describe owner-only external profiles and acknowledged-resource recovery. Nonempty live transfers and real-server compatibility have not been verified.

## Checks

```sh
pnpm --filter @lumeweb/sia-testing test
pnpm --filter @lumeweb/sia-testing check-types
pnpm --filter @lumeweb/sia-testing lint
pnpm --filter @lumeweb/sia-testing test:package
pnpm --filter @lumeweb/sia-testing test:consumers
```

Consumer checks extract and execute the complete README tests against the packed public exports in `node`, `jsdom`, and `happy-dom`. Each environment runs six ordinary tests, covering the recipes, assertion-failure cleanup, and one Fetch and MSW transport smoke, then two expected timeout failures that check cancellation and cleanup. The checked combination is Node 26.13.0, Vitest 4.1.9, jsdom 29.1.1, happy-dom 20.10.6, and MSW 2.14.6. These checks do not certify other versions, browser providers, or native storage compatibility.

The scoped Chromium tests also exercise same-origin iframe-created byte views and abort signals. They check fixture bytes, managed metadata, application upload metadata acceptance, pin metadata capture, and held-read cancellation before reader cleanup, through direct mocks and loopback Fetch. These tests import the public source facades through Vite rather than the packed exports, and the empty scoped page does not initialize the storage SDK. This coverage does not establish other browser families, workers, cross-origin frames, or native storage behavior.
