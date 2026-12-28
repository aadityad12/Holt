/**
 * What Publish shows of a clone: its branch, commits and diff. `holt` may read
 * a clone but never runs git in one, because the clone is `agent`'s and its
 * settings can name programs. `agentctl publish-preview` runs as `agent`, with
 * a git directory of its own, and only reads. No shell is involved.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import {
  changeDetailSchema,
  changesListSchema,
  changesUnavailableSchema,
  type ChangesScope,
} from "@holt/shared";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, SUDO_PATH, type ExecFileFn } from "../workspaces/agentctl.js";

export const PREVIEW_TIMEOUT_MS = 120_000;
/** The diff is cut at 768 KiB by agentctl; JSON escaping can multiply that. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_CHARS = 300;

export const clonePreviewSchema = z.strictObject({
  branch: z.string().nullable(),
  default_branch: z.string().nullable(),
  base: z.string().nullable(),
  head: z.string().nullable(),
  dirty: z.boolean(),
  dirty_paths: z.array(z.string()),
  /** `origin/<base>` is in the clone. */
  base_found: z.boolean(),
  /** The commit is not reached by any remote-tracking ref. */
  unpushed: z.boolean(),
  commits: z.array(z.string()),
  authors: z.array(z.string()),
  diff_stat: z.string(),
  diff: z.string(),
  diff_truncated: z.boolean(),
});

export type ClonePreview = z.infer<typeof clonePreviewSchema>;

export class InspectError extends Error {
  override readonly name = "InspectError";
}

/** What a clone keeps of a publish that went through. */
export interface PublishRecord {
  repo: string;
  /** The owner's GitHub login, whose fork the branch is on. */
  login: string;
  branch: string;
  head: string;
}

export interface CloneInspector {
  /** `base` is the branch to compare with; null means the clone's default branch. */
  preview(dir: string, base: string | null): Promise<ClonePreview>;
  /**
   * Adds the remote `fork`, its ref and the tracking of the branch to the clone,
   * through `agentctl publish-record`, which runs as `agent`. The owner who
   * published never writes in the clone.
   */
  record(dir: string, record: PublishRecord): Promise<void>;
}

const runFile: ExecFileFn = async (file, args, options) => {
  const { stdout } = await promisify(execFile)(file, [...args], { ...options, encoding: "utf8" });
  return { stdout };
};

function reason(error: unknown): string {
  const { stderr, killed } = error as { stderr?: unknown; killed?: unknown };
  if (killed === true) return "it did not finish in time";
  const lines = typeof stderr === "string" ? stderr.split("\n") : [];
  const line = lines.filter((text) => text !== "" && !text.startsWith("usage:")).at(-1);
  const message = line ?? (error instanceof Error ? error.message : String(error));
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

export const RECORD_TIMEOUT_MS = 60_000;

export function createCloneInspector(options: { execFile?: ExecFileFn } = {}): CloneInspector {
  const exec = options.execFile ?? runFile;
  return {
    async record(dir, { repo, login, branch, head }) {
      if (!dir.startsWith("/") || /[\0\n]/.test(dir)) {
        throw new InspectError("bad directory");
      }
      try {
        await exec(
          SUDO_PATH,
          ["-n", "-u", "agent", AGENTCTL_PATH, "publish-record", dir, repo, login, branch, head],
          { timeout: RECORD_TIMEOUT_MS, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin" } },
        );
      } catch (error) {
        throw new InspectError(`agentctl publish-record failed: ${reason(error)}`, {
          cause: error,
        });
      }
    },
    async preview(dir, base) {
      if (!dir.startsWith("/") || /[\0\n]/.test(dir)) {
        throw new InspectError("bad directory");
      }
      const args = ["-n", "-u", "agent", AGENTCTL_PATH, "publish-preview", dir];
      if (base !== null) args.push(base);
      let stdout: string;
      try {
        ({ stdout } = await exec(SUDO_PATH, args, {
          timeout: PREVIEW_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: { PATH: "/usr/bin:/bin" },
        }));
      } catch (error) {
        throw new InspectError(`agentctl publish-preview failed: ${reason(error)}`, {
          cause: error,
        });
      }
      let json: unknown;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = undefined;
      }
      const parsed = clonePreviewSchema.safeParse(json);
      if (!parsed.success) {
        throw new InspectError("agentctl publish-preview did not print a preview");
      }
      return parsed.data;
    },
  };
}

const CHANGES_CACHE_TTL_MS = 2_500;
const CHANGES_CACHE_MAX = 32;

/** The Changes reader uses the same read-only bridge as Publish, with short-TTL caching and in-flight deduplication. */
export function createChangesInspector(exec: ExecFileFn = runFile) {
  type ChangesResult =
    | z.infer<typeof changesUnavailableSchema>
    | z.infer<typeof changesListSchema>
    | z.infer<typeof changeDetailSchema>;
  const cache = new Map<string, { at: number; value: ChangesResult }>();
  const inFlight = new Map<string, Promise<ChangesResult>>();

  return async (
    dir: string,
    scope: ChangesScope,
    selection?: { id: string; view: "diff" | "whole" },
    base?: string | null,
  ) => {
    if (!dir.startsWith("/") || /[\0\n]/.test(dir)) throw new InspectError("bad directory");
    const key = `${dir}\0${scope}\0${base ?? ""}\0${selection?.id ?? ""}\0${selection?.view ?? ""}`;
    const now = Date.now();
    const cached = cache.get(key);
    if (cached !== undefined && now - cached.at < CHANGES_CACHE_TTL_MS) {
      return cached.value;
    }
    const existing = inFlight.get(key);
    if (existing !== undefined) {
      return existing;
    }

    const args = ["-n", "-u", "agent", AGENTCTL_PATH, "changes", dir, scope];
    if (base != null) args.push(`--base=${base}`);
    if (selection !== undefined) args.push(selection.id, selection.view);

    const run = (async (): Promise<ChangesResult> => {
      try {
        const { stdout } = await exec(SUDO_PATH, args, {
          timeout: PREVIEW_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: { PATH: "/usr/bin:/bin" },
        });
        const json: unknown = JSON.parse(stdout);
        const unavailable = changesUnavailableSchema.safeParse(json);
        if (unavailable.success) return unavailable.data;
        if (selection === undefined) {
          const list = changesListSchema.parse(json);
          const result: ChangesResult = {
            ...list,
            files: list.files.map((file) => ({
              ...file,
              path: redactText(file.path),
              old_path: file.old_path === null ? null : redactText(file.old_path),
            })),
          };
          if (cache.size >= CHANGES_CACHE_MAX) {
            const oldest = cache.keys().next();
            if (!oldest.done) cache.delete(oldest.value);
          }
          cache.set(key, { at: Date.now(), value: result });
          return result;
        }
        const detail = changeDetailSchema.parse(json);
        const result: ChangesResult = {
          ...detail,
          patch: redactText(detail.patch),
          text: detail.text === null ? null : redactText(detail.text),
        };
        if (cache.size >= CHANGES_CACHE_MAX) {
          const oldest = cache.keys().next();
          if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(key, { at: Date.now(), value: result });
        return result;
      } catch (error) {
        throw new InspectError(`agentctl changes failed: ${reason(error)}`, { cause: error });
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, run);
    return run;
  };
}
