/**
 * Holt's two calls into the clones, both through the one sudo rule that lets
 * `holt` run `agentctl` as `agent`. No shell is involved.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { workspaceStatusSchema, type WorkspaceStatus } from "@holt/shared";
import { redactText } from "../redact.js";
import { isWorkspaceRepo } from "./repo.js";

export const SUDO_PATH = "/usr/bin/sudo";
export const AGENTCTL_PATH = "/usr/local/libexec/holt/agentctl";
/** Longer than agentctl's own limits, so it stops git itself first. */
export const CLONE_TIMEOUT_MS = 900_000;
export const STATUS_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_CHARS = 300;

export class AgentctlError extends Error {
  override readonly name = "AgentctlError";
}

export type CloneResult = "cloned" | "exists";

/** What the workspaces code needs from `agentctl`. Tests inject a fake. */
export interface AgentctlRunner {
  clone(repo: string): Promise<CloneResult>;
  workspaceStatus(repo: string): Promise<WorkspaceStatus>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

const runFile: ExecFileFn = async (file, args, options) => {
  const { stdout } = await promisify(execFile)(file, [...args], { ...options, encoding: "utf8" });
  return { stdout };
};

/** The last line agentctl or git wrote, which says what went wrong. */
function reason(error: unknown): string {
  const { stderr, killed } = error as { stderr?: unknown; killed?: unknown };
  if (killed === true) {
    return "it did not finish in time";
  }
  const lines = typeof stderr === "string" ? stderr.split("\n") : [];
  const line = lines.filter((text) => text !== "" && !text.startsWith("usage:")).at(-1);
  const message = line ?? (error instanceof Error ? error.message : String(error));
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

export function createAgentctlRunner(options: { execFile?: ExecFileFn } = {}): AgentctlRunner {
  const exec = options.execFile ?? runFile;

  async function run(subcommand: string, repo: string, timeout: number): Promise<string> {
    if (!isWorkspaceRepo(repo)) {
      throw new AgentctlError("bad repository name");
    }
    try {
      const { stdout } = await exec(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, subcommand, repo],
        { timeout, maxBuffer: MAX_OUTPUT_BYTES, env: { PATH: "/usr/bin:/bin" } },
      );
      return stdout;
    } catch (error) {
      throw new AgentctlError(`agentctl ${subcommand} failed: ${reason(error)}`, {
        cause: error,
      });
    }
  }

  return {
    async clone(repo) {
      const printed = (await run("clone", repo, CLONE_TIMEOUT_MS)).trim();
      if (printed !== "cloned" && printed !== "exists") {
        throw new AgentctlError("agentctl clone printed something else than cloned or exists");
      }
      return printed;
    },
    async workspaceStatus(repo) {
      const printed = await run("workspace-status", repo, STATUS_TIMEOUT_MS);
      let json: unknown;
      try {
        json = JSON.parse(printed);
      } catch {
        json = undefined;
      }
      const status = workspaceStatusSchema.safeParse(json);
      if (!status.success) {
        throw new AgentctlError("agentctl workspace-status did not print a status");
      }
      return status.data;
    },
  };
}
