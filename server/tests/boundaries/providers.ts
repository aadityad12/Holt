/** The providers of the boundary tests: one that can run every mode, and ones that cannot. */
import type { HoltConfig } from "../../src/config.js";

export const PROVIDER = "agent-cli";

const base = { argv: ["agent-cli"], prompt: "work on {key}" };

export const BOUNDARY_PROVIDERS: HoltConfig["providers"] = {
  [PROVIDER]: { ...base, supports_read_only: true, read_only_args: ["--read-only"] },
  writer: { ...base, supports_read_only: false, read_only_args: [] },
  unprompted: {
    ...base,
    argv: ["agent-cli", "--yolo"],
    supports_read_only: true,
    read_only_args: [],
  },
  looseown: {
    ...base,
    supports_read_only: true,
    read_only_args: ["--permission-mode", "bypassPermissions"],
  },
  wrapped: {
    ...base,
    argv: ["bash", "-c", "agent-cli"],
    supports_read_only: true,
    read_only_args: [],
  },
};
