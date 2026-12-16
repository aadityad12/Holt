import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  use: { baseURL: "http://127.0.0.1:4173", browserName: "chromium" },
  webServer: {
    command: "node e2e/server.mjs",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
  },
});
