/** Browser providers execute the public portable fixture in each supported engine. */
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { FailureMessages } from "./tests/harness/lifecycle.config.js";
const workerScript = readFileSync(
  createRequire(import.meta.url).resolve("msw/mockServiceWorker.js"),
  "utf8",
);
const lifecycle = process.env.SIA_LIFECYCLE_CASE;
export default defineConfig({
  define: { "process.env.SIA_LIFECYCLE_CASE": JSON.stringify(lifecycle ?? "") },
  plugins: [
    {
      // MSW 2 ships the worker script inside the package; msw/vite worker-only arrives in MSW 3.
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url?.split("?")[0] !== "/mockServiceWorker.js")
            return next();
          response.setHeader("content-type", "text/javascript");
          response.end(workerScript);
        });
      },
      name: "sia-msw-worker",
    },
  ],
  test: {
    include: [
      lifecycle
        ? "tests/vitest-browser/lifecycle.case.ts"
        : "tests/vitest-browser/*.browser.ts",
    ],
    reporters: ["default", "json", new FailureMessages()],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }, { browser: "firefox" }],
    },
  },
});
