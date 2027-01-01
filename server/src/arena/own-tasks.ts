/**
 * The owner's own tasks: a commit of a project, what to do with it, and maybe a check. Each is a
 * folder in the format of the starter tasks, private to this server's user.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ArenaCreateTaskRequest } from "@holt/shared";
import { z } from "zod";
import { runAgentctl, type RunAgentctl } from "../workspaces/editor.js";
import {
  ArenaTaskError,
  isSafeTaskRelativePath,
  loadArenaTask,
  type LoadedArenaTask,
  type TaskManifest,
} from "./tasks.js";

/** No starter task is called like this. */
const OWN_TASK_ID_RE = /^own-[0-9a-f]{16}$/;

export interface CommitFiles {
  commit: string;
  files: { path: string; executable: boolean; content: Buffer }[];
  /** Links, submodules and paths that cannot be kept. */
  skipped: number;
}

export type ReadCommit = (dir: string, startAt: string) => Promise<CommitFiles>;

const commitFilesSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("ok"),
    commit: z.string().regex(/^[0-9a-f]{40,64}$/),
    files: z.array(z.strictObject({ path: z.string(), executable: z.boolean(), data: z.base64() })),
    skipped: z.number().int().nonnegative(),
  }),
  z.strictObject({ state: z.enum(["clone_missing", "commit_missing", "too_large"]) }),
]);

const REFUSALS = {
  clone_missing: "This project's folder has no git repository to start from.",
  commit_missing: "The project has no branch, tag or commit of that name.",
  too_large: "That commit has more than 5,000 files or 16 MB, which is too much for a task.",
};

/** The committed files of a project, read as `agent`, to whom they belong. */
export function createCommitReader(run: RunAgentctl = runAgentctl): ReadCommit {
  return async (dir, startAt) => {
    const answer = commitFilesSchema.parse(JSON.parse(await run(["commit-files", dir, startAt])));
    if (answer.state !== "ok") throw new ArenaTaskError([REFUSALS[answer.state]]);
    const kept = answer.files.filter((file) => isSafeTaskRelativePath(file.path));
    return {
      commit: answer.commit,
      files: kept.map(({ data, ...file }) => ({ ...file, content: Buffer.from(data, "base64") })),
      skipped: answer.skipped + answer.files.length - kept.length,
    };
  };
}

/** Writes a task whole or not at all, and only one that the loader accepts. */
async function writeTask(
  root: string,
  id: string,
  request: ArenaCreateTaskRequest,
  start: CommitFiles,
): Promise<LoadedArenaTask> {
  const unsafe = request.hidden_files.find((file) => !isSafeTaskRelativePath(file.path));
  if (unsafe !== undefined) {
    throw new ArenaTaskError([`"${unsafe.path}" is not a path inside the project.`]);
  }
  const manifest: TaskManifest = {
    schema_version: 1,
    id,
    title: request.title,
    summary: request.summary,
    tier: request.tier,
    kind: request.kind,
    time_limit_seconds: request.time_limit_seconds,
    starting_point: "starting-point",
    instructions: "instructions.md",
    ...(request.hidden_files.length === 0 ? {} : { hidden_tests: "hidden-tests" }),
    ...(request.check_command === null ? {} : { check_command: request.check_command }),
    source: { commit: start.commit, skipped: start.skipped },
  };
  const stage = join(root, `.new-${id}`);
  const add = async (path: string, content: string | Buffer, executable = false) => {
    const target = join(stage, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, content, { mode: executable ? 0o700 : 0o600, flag: "wx" });
  };
  try {
    await mkdir(join(stage, "starting-point"), { recursive: true, mode: 0o700 });
    await add("task.json", `${JSON.stringify(manifest, null, 2)}\n`);
    await add("instructions.md", request.instructions);
    for (const file of start.files) {
      await add(`starting-point/${file.path}`, file.content, file.executable);
    }
    for (const file of request.hidden_files) await add(`hidden-tests/${file.path}`, file.content);
    await loadArenaTask(stage);
    await rename(stage, join(root, id));
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["EEXIST", "ENOTDIR", "EISDIR"].includes(code)) {
      throw new ArenaTaskError(["Two of the files have the same path."]);
    }
    throw error;
  }
  return loadArenaTask(join(root, id));
}

export class OwnTasks {
  /** Only Holt writes here, so each is read and hashed once. */
  private readonly loaded = new Map<string, LoadedArenaTask>();

  constructor(
    private readonly root: string,
    private readonly logger?: { warn: (fields: object, message: string) => void },
  ) {}

  async list(): Promise<LoadedArenaTask[]> {
    const names = existsSync(this.root) ? await readdir(this.root) : [];
    const tasks = await Promise.all(names.map((name) => this.get(name)));
    return tasks.filter((task) => task !== undefined);
  }

  async get(id: string): Promise<LoadedArenaTask | undefined> {
    const dir = join(this.root, id);
    if (!OWN_TASK_ID_RE.test(id) || !existsSync(dir)) return undefined;
    let task = this.loaded.get(id);
    if (task === undefined) {
      try {
        task = await loadArenaTask(dir);
      } catch (error) {
        this.logger?.warn({ err: error, task_id: id }, "an own Arena task could not be read");
        return undefined;
      }
      this.loaded.set(id, task);
    }
    return task;
  }

  /** Of a task that `get` or `list` gave. */
  has(id: string): boolean {
    return this.loaded.has(id);
  }

  async create(request: ArenaCreateTaskRequest, start: CommitFiles): Promise<LoadedArenaTask> {
    const id = `own-${randomBytes(8).toString("hex")}`;
    const task = await writeTask(this.root, id, request, start);
    this.loaded.set(id, task);
    return task;
  }

  async remove(id: string): Promise<void> {
    this.loaded.delete(id);
    await rm(join(this.root, id), { recursive: true, force: true });
  }
}
