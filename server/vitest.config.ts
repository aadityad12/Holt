import { configDefaults, defineConfig } from "vitest/config";
import { NEEDS_OSS_SCOUT, sharedConfig } from "./vitest.shared.js";

export default defineConfig({
  resolve: { conditions: [...sharedConfig.resolve.conditions] },
  test: {
    pool: sharedConfig.pool,
    exclude: [...configDefaults.exclude, ...NEEDS_OSS_SCOUT],
  },
});
