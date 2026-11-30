import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    conditions: ["development"],
  },
  test: {
    // Tests change the process umask, which worker threads do not allow.
    pool: "forks",
  },
});
