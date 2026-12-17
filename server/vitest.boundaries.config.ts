/** The boundary tests alone (`pnpm test:boundaries`), the guard's included. */
import { defineConfig } from "vitest/config";
import { sharedConfig } from "./vitest.shared.js";

export default defineConfig({
  resolve: { conditions: [...sharedConfig.resolve.conditions] },
  test: {
    pool: sharedConfig.pool,
    include: ["tests/boundaries/**/*.test.ts"],
  },
});
