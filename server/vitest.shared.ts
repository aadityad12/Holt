/** What every test run of the server needs. */
export const sharedConfig = {
  resolve: {
    conditions: ["development"],
  },
  // Tests change the process umask, which worker threads do not allow.
  pool: "forks",
} as const;

/** Needs the oss-scout checkout, so only the boundary run has it. */
export const NEEDS_OSS_SCOUT = [
  "tests/boundaries/guard.test.ts",
  "tests/boundaries/guard-note-parity.test.ts",
] as const;
