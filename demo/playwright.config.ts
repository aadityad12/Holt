import { defineConfig } from "@playwright/test";

/** The demo's own browser test. It starts its own demo (e2e/demo.spec.ts). */
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  use: { browserName: "chromium", viewport: { width: 1440, height: 900 } },
});
