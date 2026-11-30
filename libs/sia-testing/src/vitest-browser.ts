/**
 * Vitest browser fixtures put a mock Sia endpoint behind the page's own fetch.
 *
 * A browser test needs a mock run, an endpoint whose MSW handlers intercept
 * fetch inside the page, and the endpoint URL plus credential handed to the app
 * under test. The fixture owns that sequence, so the run is closed even when an
 * assertion or a dependent fixture throws. The service worker is registered per
 * test file because a browser keeps one registration per origin; per-test
 * isolation comes from a fresh mock and endpoint, not a fresh worker.
 */
import type { TestAPI } from "vitest";
import { createMockSia } from "./mock.js";
import type {
  ActorRef,
  AppDefinition,
  BrowserAccess,
  MockOptions,
  MockRun,
  MockSia,
  RunLimits,
} from "./mock.js";
import { importPeer } from "./testing/peer.js";
import type { MockCredential } from "./testing/runtime.js";

const { test } = await importPeer("vitest", () => import("vitest"));

/** A value, or a function of the fresh mock when the value belongs to the run. */
export type SiaBrowserBinding<T> =
  ((input: { mock: MockSia; run: MockRun }) => T) | T;
export interface SiaBrowserFixtures {
  readonly sia: SiaBrowserRun;
}
export interface SiaBrowserRun {
  /** Client id the endpoint addresses as `<clientId>/<operation>`. */
  readonly client: string;
  /** `MockCredential` minted by `endpoint.connection({ access, as })`. */
  readonly credential: MockCredential;
  readonly mock: MockSia;
  readonly run: MockRun;
  /** `${baseUrl}sia-test/`, the root the app's endpoint points at. */
  readonly url: string;
}
export type SiaBrowserTest = TestAPI<SiaBrowserFixtures>;
export interface SiaBrowserTestOptions {
  /** Access handed to `endpoint.connection`; defaults to `run.ownerAccess`. */
  readonly access?: SiaBrowserBinding<BrowserAccess>;
  readonly app: AppDefinition;
  /** Actor handed to `endpoint.connection`; defaults to `mock.actor("browser")`. */
  readonly as?: SiaBrowserBinding<ActorRef>;
  /** Origin the handlers and the connection URL root under. */
  readonly baseUrl?: string;
  readonly limits?: Partial<RunLimits>;
  readonly options?: MockOptions;
  readonly workerOptions?: Record<string, unknown>;
}
export interface SiaBrowserWorker {
  resetHandlers(): void;
  use(...handlers: unknown[]): void;
}

export type {
  AppDefinition,
  BrowserAccess,
  MockOptions,
  MockRun,
  MockSia,
  RunLimits,
};
export type { MockCredential };

let interceptor: Promise<SiaBrowserWorker> | undefined;

/** One worker serves the file, so a concurrent test would reset a sibling's handlers. */
export function assertSerialTest(running: number): void {
  if (running > 0)
    throw new Error(
      "createSiaBrowserTest runs one test at a time in a file. The file's MSW worker is shared, so remove .concurrent from this file.",
    );
}

/** Endpoint first, mock second, and both attempted when either one rejects. */
export function closeEndpointAndMock(
  closeEndpoint: () => Promise<void>,
  closeMock: () => Promise<void>,
): Promise<void> {
  return (async () => {
    const failures: unknown[] = [];
    for (const close of [closeEndpoint, closeMock]) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Sia browser teardown failed");
  })();
}

export function createSiaBrowserTest(
  options: SiaBrowserTestOptions,
): SiaBrowserTest {
  if (typeof window === "undefined" || typeof window.fetch !== "function")
    throw new Error(
      "createSiaBrowserTest needs a browser environment. Use createSiaTest from @lumeweb/sia-testing/vitest in Node.",
    );
  let running = 0;
  return test.extend<SiaBrowserFixtures>({
    sia: async ({ onTestFinished, signal }, use) => {
      // One worker serves the file, so a finishing test resets handlers a concurrent test still needs.
      assertSerialTest(running);
      running += 1;
      try {
        // The handler adapter imports msw, so it loads with the same named-peer error.
        const { createMockHandlers } = await importPeer(
          "msw",
          () => import("./msw.js"),
        );
        const mock = createMockSia(options.options);
        const endpoint = createMockHandlers(mock, {
          baseUrl: options.baseUrl ?? "https://sia.mock/",
        });
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= closeEndpointAndMock(
            () => endpoint.close(),
            () => mock.close(),
          ));
        let runFailed = false;
        onTestFinished(async () => {
          if (!runFailed) await close();
        });
        try {
          await mock.run(
            {
              app: options.app,
              ...(options.limits === undefined
                ? {}
                : { limits: options.limits }),
              signal,
            },
            async (run) => {
              const worker = await startWorker(options);
              worker.use(...endpoint.handlers);
              try {
                const connection = endpoint.connection({
                  access: binding(
                    options.access,
                    mock,
                    run,
                    () => run.ownerAccess,
                  ),
                  as: binding(options.as, mock, run, () =>
                    mock.actor("browser"),
                  ),
                });
                await use({
                  client: connection.client,
                  credential: connection.credential,
                  mock,
                  run,
                  url: connection.url,
                });
              } finally {
                worker.resetHandlers();
              }
            },
          );
        } catch (error) {
          runFailed = true;
          throw error;
        } finally {
          // Dynamic skip bypasses onTestFinished; finally still releases owned state.
          if (runFailed) await close().catch(() => undefined);
          else await close();
        }
      } finally {
        running -= 1;
      }
    },
  });
}

function binding<T>(
  value: SiaBrowserBinding<T> | undefined,
  mock: MockSia,
  run: MockRun,
  fallback: () => T,
): T {
  if (value === undefined) return fallback();
  return typeof value === "function"
    ? (value as (input: { mock: MockSia; run: MockRun }) => T)({ mock, run })
    : value;
}

/** One service worker per test file: `use` replaces handlers per test. */
async function startWorker(
  options: SiaBrowserTestOptions,
): Promise<SiaBrowserWorker> {
  interceptor ??= (async () => {
    const { setupWorker } = await importPeer(
      "msw",
      () => import("msw/browser"),
    );
    const worker = setupWorker();
    await worker.start({
      onUnhandledRequest: "bypass",
      ...options.workerOptions,
    });
    return worker;
  })();
  return interceptor;
}
