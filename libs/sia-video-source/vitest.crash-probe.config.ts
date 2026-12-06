// Firefox crash probe: one browser over one shard, with launch prefs chosen by env.
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import path from "node:path";

const firefoxUserPrefs = process.env.SIA_FIREFOX_PREFS
  ? JSON.parse(process.env.SIA_FIREFOX_PREFS)
  : {};

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: "playback (firefox)",
          include: ["src/__tests__/**/*.spec.ts"],
          exclude: ["src/__tests__/**/*.declarations.spec.ts"],
          browser: {
            enabled: true,
            provider: playwright(),
            instances: [
              {
                browser: "firefox" as const,
                headless: true,
                launch: { firefoxUserPrefs },
              },
            ],
          },
          hookTimeout: 60000,
          testTimeout: 60000,
        },
      },
    ],
  },
} as any);
