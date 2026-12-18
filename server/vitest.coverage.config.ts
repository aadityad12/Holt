/**
 * The coverage gate: the whole server suite, at least 85 % of the lines of
 * each folder that enforces a boundary, and of all of them together. The
 * guard's test is left out: it runs no code of the server.
 */
import { configDefaults, defineConfig } from "vitest/config";
import { NEEDS_OSS_SCOUT, sharedConfig } from "./vitest.shared.js";

export const MINIMUM_LINES = 85;

/** The folders the gate holds, and the credential module, which is one file. */
export const GATED = ["src/auth", "src/dispatch", "src/sessions", "src/credentials.ts"];

const globOf = (path: string): string => (path.endsWith(".ts") ? path : `${path}/**`);

export default defineConfig({
  resolve: { conditions: [...sharedConfig.resolve.conditions] },
  test: {
    pool: sharedConfig.pool,
    exclude: [...configDefaults.exclude, ...NEEDS_OSS_SCOUT],
    coverage: {
      enabled: true,
      provider: "v8",
      include: GATED.map((path) => (path.endsWith(".ts") ? path : `${path}/**/*.ts`)),
      reporter: [["text", { skipFull: false }], "json-summary"],
      reportsDirectory: "coverage",
      thresholds: {
        lines: MINIMUM_LINES,
        ...Object.fromEntries(GATED.map((path) => [globOf(path), { lines: MINIMUM_LINES }])),
      },
    },
  },
});
