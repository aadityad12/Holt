/**
 * Holt's two calls into the clones, both through the one sudo rule that lets
 * `holt` run `agentctl` as `agent`. No shell is involved.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSessionId, workspaceStatusSchema, type WorkspaceStatus } from "@holt/shared";
import { redactText } from "../redact.js";
import { isWorkspaceRepo } from "./repo.js";

export const SUDO_PATH = "/usr/bin/sudo";
export const CHAT_SCRATCH_ROOT = "/srv/agent/chat-workspaces";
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
  deleteScratch?(id: string, confirmed: boolean): Promise<"deleted" | "has_files" | "busy">;
  clone(repo: string): Promise<CloneResult>;
  workspaceStatus(repo: string): Promise<WorkspaceStatus & { dirty_paths?: readonly string[] }>;
  /** `git switch` to the clone's default branch. Refuses a dirty tree. */
  switchDefault(dir: string): Promise<void>;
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
/** File names from `workspace-status`, when agentctl sent them. Absent means none. */
function dirtyPathsOf(json: unknown): readonly string[] | undefined {
  if (typeof json !== "object" || json === null || !("dirty_paths" in json)) {
    return undefined;
  }
  const raw = (json as { dirty_paths?: unknown }).dirty_paths;
  if (!Array.isArray(raw)) {
    return [];
  }
  const paths: string[] = [];
  for (const entry of raw) {
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > 4096 ||
      entry.includes("\0")
    ) {
      continue;
    }
    paths.push(entry);
    if (paths.length === 32) {
      break;
    }
  }
  return paths;
}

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
    async deleteScratch(id, confirmed) {
      if (!isSessionId(id)) throw new AgentctlError("bad session id");
      const args = ["-n", "-u", "agent", AGENTCTL_PATH, "chat-cleanup", id];
      if (confirmed) args.push("--delete-files");
      const { stdout } = await exec(SUDO_PATH, args, {
        timeout: 30_000,
        maxBuffer: 1024,
        env: { PATH: "/usr/bin:/bin" },
      });
      const result = stdout.trim();
      if (result !== "deleted" && result !== "has_files" && result !== "busy") {
        throw new AgentctlError("the chat workspace could not be removed");
      }
      return result;
    },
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
      const dirty_paths = dirtyPathsOf(json);
      return dirty_paths === undefined ? status.data : { ...status.data, dirty_paths };
    },
    async switchDefault(dir) {
      if (!dir.startsWith("/") || dir.includes("\0") || dir.includes("\n")) {
        throw new AgentctlError("bad directory");
      }
      try {
        await exec(SUDO_PATH, ["-n", "-u", "agent", AGENTCTL_PATH, "switch-default", dir], {
          timeout: STATUS_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: { PATH: "/usr/bin:/bin" },
        });
      } catch (error) {
        throw new AgentctlError(`agentctl switch-default failed: ${reason(error)}`, {
          cause: error,
        });
      }
    },
  };
}
