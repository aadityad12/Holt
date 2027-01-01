/**
 * Holt's calls into the clones and project folders, all through the one sudo rule that lets
 * `holt` run `agentctl` as `agent`. No shell is involved.
 */
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, openSync } from "node:fs";
import { PassThrough, type Readable } from "node:stream";
import { promisify } from "node:util";
import {
  isCopyId,
  isProjectId,
  isSessionId,
  workspaceStatusSchema,
  type WorkspaceStatus,
} from "@holt/shared";
import { redactText } from "../redact.js";
import { isWorkspaceRepo } from "./repo.js";

export const SUDO_PATH = "/usr/bin/sudo";
export const CHAT_SCRATCH_ROOT = "/srv/agent/chat-workspaces";
export const CHAT_ATTACHMENTS_ROOT = "/srv/agent/chat-attachments";
export const AGENTCTL_PATH = "/usr/local/libexec/holt/agentctl";
const ATTACHMENT_FILE_RE = /^att_[0-9a-f]{24}\.[a-z0-9]{1,10}$/;
const ATTACHMENT_NOT_FOUND_CODE = 3;
/** Longer than agentctl's own limits, so it stops git itself first. */
export const CLONE_TIMEOUT_MS = 900_000;
export const STATUS_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_CHARS = 300;

export class AgentctlError extends Error {
  override readonly name = "AgentctlError";
}

export type CloneResult = "cloned" | "exists";
export type RemoveResult = "deleted" | "has_work" | "busy";

/** One commit of a pull request. `agentctl` checks each part again. */
export interface PullCommit {
  number: number;
  commit: string;
  /** The branch it goes into. */
  base: string;
}

/** What the workspaces code needs from `agentctl`. Tests inject a fake. */
export interface AgentctlRunner {
  deleteScratch?(id: string, confirmed: boolean): Promise<"deleted" | "has_files" | "busy">;
  putAttachment?(
    sessionId: string,
    storedName: string,
    sourcePath: string,
    sizeBytes: number,
  ): Promise<"stored" | "exists">;
  getAttachment?(sessionId: string, storedName: string): Promise<Readable | undefined>;
  deleteAttachments?(id: string, confirmed: boolean): Promise<"deleted" | "has_files" | "busy">;
  clone(repo: string): Promise<CloneResult>;
  /** A separate clone of `repo` in the folder `copyId`, on a new branch, which is at the commit
   * of a pull request when one is given. */
  cloneCopy(repo: string, copyId: string, pull?: PullCommit): Promise<CloneResult>;
  /** The empty folder of a project with no repository. Fine when it is there. */
  createFolder(projectId: string): Promise<void>;
  /**
   * Deletes a clone (`owner/repo`), a copy or a project's folder. Without
   * `confirmed`, only when nothing in it would be lost. Gone already is `deleted`.
   */
  removeFolder(target: string, confirmed: boolean): Promise<RemoveResult>;
  /** The state of a project's clone (`owner/repo`) or of a copy, by its id. */
  workspaceStatus(target: string): Promise<WorkspaceStatus & { dirty_paths?: readonly string[] }>;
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

  /** Every argument is a name checked by the caller: nothing the owner typed gets here. */
  async function run(subcommand: string, args: readonly string[], timeout: number) {
    try {
      const { stdout } = await exec(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, subcommand, ...args],
        { timeout, maxBuffer: MAX_OUTPUT_BYTES, env: { PATH: "/usr/bin:/bin" } },
      );
      return stdout;
    } catch (error) {
      throw new AgentctlError(`agentctl ${subcommand} failed: ${reason(error)}`, {
        cause: error,
      });
    }
  }

  function checkRepo(repo: string): void {
    if (!isWorkspaceRepo(repo)) throw new AgentctlError("bad repository name");
  }

  function cloneResult(subcommand: string, stdout: string): CloneResult {
    const printed = stdout.trim();
    if (printed !== "cloned" && printed !== "exists") {
      throw new AgentctlError(
        `agentctl ${subcommand} printed something else than cloned or exists`,
      );
    }
    return printed;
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
    async putAttachment(sessionId, storedName, sourcePath, sizeBytes) {
      if (!isSessionId(sessionId)) throw new AgentctlError("bad session id");
      if (!ATTACHMENT_FILE_RE.test(storedName)) throw new AgentctlError("bad attachment name");
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
        throw new AgentctlError("bad attachment size");
      }
      const fd = openSync(sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const source = createReadStream("", { fd, autoClose: true });
      const child = spawn(
        SUDO_PATH,
        [
          "-n",
          "-u",
          "agent",
          AGENTCTL_PATH,
          "chat-attachment",
          "put",
          sessionId,
          storedName,
          String(sizeBytes),
        ],
        { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 1024) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 2048) stderr += chunk;
      });
      child.stdin.on("error", () => undefined);
      source.pipe(child.stdin);
      const timer = setTimeout(() => child.kill("SIGTERM"), 65_000);
      timer.unref();
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          source.on("error", (err) => {
            child.kill("SIGTERM");
            reject(err);
          });
          child.on("error", reject);
          child.on("close", (exitCode) => resolve(exitCode));
        });
        if (code !== 0) {
          throw new AgentctlError(`agentctl chat-attachment put failed: ${reason({ stderr })}`);
        }
        const result = stdout.trim();
        if (result !== "stored" && result !== "exists") {
          throw new AgentctlError("the attachment could not be stored");
        }
        return result;
      } finally {
        clearTimeout(timer);
        source.destroy();
      }
    },
    async getAttachment(sessionId, storedName) {
      if (!isSessionId(sessionId)) throw new AgentctlError("bad session id");
      if (!ATTACHMENT_FILE_RE.test(storedName)) throw new AgentctlError("bad attachment name");
      const child = spawn(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, "chat-attachment", "get", sessionId, storedName],
        { stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 2048) stderr += chunk;
      });
      const timer = setTimeout(() => child.kill("SIGTERM"), 65_000);
      timer.unref();
      return await new Promise<Readable | undefined>((resolve, reject) => {
        const stream = new PassThrough();
        let settled = false;
        const finish = (err?: Error, value?: Readable) => {
          if (settled) return;
          settled = true;
          if (err !== undefined) {
            clearTimeout(timer);
            reject(err);
          } else {
            resolve(value);
          }
        };
        child.stdout.once("data", (first: Buffer) => {
          if (!settled) finish(undefined, stream);
          if (!stream.write(first)) {
            child.stdout.pause();
            stream.once("drain", () => {
              if (!stream.destroyed) child.stdout.pipe(stream, { end: false });
            });
          } else {
            child.stdout.pipe(stream, { end: false });
          }
        });
        stream.on("close", () => {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          if (!settled)
            finish(new AgentctlError(`agentctl chat-attachment get failed: ${reason(error)}`));
          else stream.destroy(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (!settled) {
            if (code === ATTACHMENT_NOT_FOUND_CODE) {
              finish(undefined, undefined);
            } else if (code === 0) {
              stream.end();
              finish(undefined, stream);
            } else {
              finish(
                new AgentctlError(`agentctl chat-attachment get failed: ${reason({ stderr })}`),
              );
            }
            return;
          }
          if (code === 0) stream.end();
          else stream.destroy(new AgentctlError("attachment stream interrupted"));
        });
      });
    },
    async deleteAttachments(id, confirmed) {
      if (!isSessionId(id)) throw new AgentctlError("bad session id");
      const args = ["-n", "-u", "agent", AGENTCTL_PATH, "chat-attachment", "cleanup", id];
      if (confirmed) args.push("--delete-files");
      const { stdout } = await exec(SUDO_PATH, args, {
        timeout: 30_000,
        maxBuffer: 1024,
        env: { PATH: "/usr/bin:/bin" },
      });
      const result = stdout.trim();
      if (result !== "deleted" && result !== "has_files" && result !== "busy") {
        throw new AgentctlError("the chat attachments could not be removed");
      }
      return result;
    },
    async clone(repo) {
      checkRepo(repo);
      return cloneResult("clone", await run("clone", [repo], CLONE_TIMEOUT_MS));
    },
    async cloneCopy(repo, copyId, pull) {
      checkRepo(repo);
      if (!isCopyId(copyId)) throw new AgentctlError("bad copy id");
      const at = pull === undefined ? [] : [String(pull.number), pull.commit, pull.base];
      return cloneResult(
        "clone-copy",
        await run("clone-copy", [repo, copyId, ...at], CLONE_TIMEOUT_MS),
      );
    },
    async createFolder(projectId) {
      if (!isProjectId(projectId)) throw new AgentctlError("bad project id");
      const printed = (await run("project-create", [projectId], 30_000)).trim();
      if (printed !== "created" && printed !== "exists") {
        throw new AgentctlError("the project folder could not be made");
      }
    },
    async removeFolder(target, confirmed) {
      if (!isCopyId(target) && !isProjectId(target)) checkRepo(target);
      const args = confirmed ? [target, "--delete-files"] : [target];
      const printed = (await run("folder-remove", args, STATUS_TIMEOUT_MS)).trim();
      if (printed !== "deleted" && printed !== "has_work" && printed !== "busy") {
        throw new AgentctlError("the folder could not be removed");
      }
      return printed;
    },
    async workspaceStatus(target) {
      if (!isCopyId(target)) checkRepo(target);
      const printed = await run("workspace-status", [target], STATUS_TIMEOUT_MS);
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
