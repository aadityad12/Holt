/**
 * Arena task loading, deterministic SHA-256 versioning, workspace creation, and
 * hostile-workspace-safe hidden-test injection.
 *
 * Security invariants:
 * - No symlink is ever followed when reading a task folder, hashing it, copying
 *   its starting point, or injecting hidden tests into a finished workspace.
 * - All directory traversal inside untrusted or finished workspaces opens one
 *   path component at a time through `/proc/self/fd/<dirFd>/<name>` with
 *   `O_NOFOLLOW`, rejecting symlinks, non-directories, special files, and hard
 *   links so a hostile agent cannot redirect writes outside the workspace.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ArenaTaskKind, ArenaTaskTier } from "@holt/shared";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export const TASK_SCHEMA_VERSION = 1 as const;

// As in `@holt/shared`, whose code is not imported here: the broker loads this file by itself.
const TASK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TIERS = { S: "S", M: "M", L: "L" } as const satisfies { [T in ArenaTaskTier]: T };
const KINDS = {
  "bulk-implementation": "bulk-implementation",
  debugging: "debugging",
  refactor: "refactor",
  "test-writing": "test-writing",
  "code-review": "code-review",
} as const satisfies { [K in ArenaTaskKind]: K };

/** Fixed git commit identity and date so every starting-point commit hash is reproducible. */
export const FIXED_GIT_IDENTITY = {
  name: "Holt Arena",
  email: "arena@holt.local",
  date: "2025-01-01T00:00:00Z",
} as const;

const MAX_TREE_DEPTH = 64;
const MAX_TREE_ENTRIES = 10_000;
const MAX_TASK_FILE_BYTES = 16 * 1024 * 1024;
const MAX_CHECK_ARGS = 32;
const MAX_CHECK_ARG_CHARS = 1024;

// Matching control characters is the point of this pattern.
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const BARE_PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every problem found while validating, hashing, or copying an Arena task. */
export class ArenaTaskError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("; "));
    this.name = "ArenaTaskError";
    this.problems = problems;
  }
}

function str(): z.ZodString {
  return z.string({
    error: (issue) => (issue.input === undefined ? "is required" : "must be a string"),
  });
}

/**
 * Relative POSIX path inside a task folder or workspace: no leading or trailing
 * slash, no backslashes, no control chars, no `.`, `..`, or `.git` segments.
 */
export function isSafeTaskRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 240 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("//") ||
    HAS_CONTROL.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".." && segment !== ".git",
  );
}

const safeRelativePathSchema = (): z.ZodString =>
  str().refine(isSafeTaskRelativePath, {
    error: "must be a safe relative POSIX path inside the task folder (no /, \\, ., .., or .git)",
  });

const checkArgSchema = (): z.ZodString =>
  str()
    .min(1, { error: "must not be empty" })
    .max(MAX_CHECK_ARG_CHARS, { error: `must be at most ${MAX_CHECK_ARG_CHARS} characters` })
    .refine((value) => !value.includes("\0"), { error: "must not contain NUL bytes" });

export const taskManifestSchema = z
  .strictObject({
    schema_version: z.literal(TASK_SCHEMA_VERSION),
    id: str().regex(TASK_ID_RE, {
      error:
        'must start with a lower case letter or digit and use only letters, digits, "_" and "-"',
    }),
    title: str()
      .trim()
      .min(1, { error: "must not be empty" })
      .max(160, { error: "must be at most 160 characters" })
      .refine((value) => !HAS_CONTROL.test(value), {
        error: "must not contain control characters",
      }),
    /** One sentence on what the agent has to do. */
    summary: str().trim().max(300, { error: "must be at most 300 characters" }),
    /** How many tests the check reports; the score is out of them. */
    cases: z.number().int().min(1).max(500).optional(),
    /** For the owner's own task: the commit it starts from, and what of it was left out. */
    source: z
      .strictObject({
        commit: str().regex(/^[0-9a-f]{40,64}$/),
        skipped: z.number().int().nonnegative(),
      })
      .optional(),
    tier: z.enum(TIERS, {
      error: `must be one of ${Object.keys(TIERS).join(", ")}`,
    }),
    kind: z.enum(KINDS, {
      error: `must be one of ${Object.keys(KINDS).join(", ")}`,
    }),
    time_limit_seconds: z
      .number({ error: "must be a whole number of seconds from 30 to 7200" })
      .int({ error: "must be a whole number of seconds from 30 to 7200" })
      .min(30, { error: "must be a whole number of seconds from 30 to 7200" })
      .max(7200, { error: "must be a whole number of seconds from 30 to 7200" }),
    starting_point: safeRelativePathSchema().default("starting-point"),
    instructions: safeRelativePathSchema().default("instructions.md"),
    /** Left out together with `check_command` when only votes judge the task. */
    hidden_tests: safeRelativePathSchema().optional(),
    check_command: z
      .array(checkArgSchema(), { error: "must be a list of command arguments" })
      .min(1, { error: "must name the program to run" })
      .max(MAX_CHECK_ARGS, { error: `must be at most ${MAX_CHECK_ARGS} arguments` })
      .refine((argv) => BARE_PROGRAM_RE.test(argv[0] ?? ""), {
        error:
          "the check program must be a bare program name (no path separators, not starting with -)",
      })
      .optional(),
  })
  .superRefine((manifest, context) => {
    if (manifest.check_command === undefined) {
      for (const key of ["hidden_tests", "cases"] as const) {
        if (manifest[key] !== undefined) {
          context.addIssue({ code: "custom", path: [key], message: "needs a check command" });
        }
      }
    }
    if (manifest.hidden_tests !== undefined) {
      if (pathsOverlap(manifest.starting_point, manifest.hidden_tests)) {
        context.addIssue({
          code: "custom",
          path: ["hidden_tests"],
          message: "must not overlap with starting_point",
        });
      }
      if (pathsOverlap(manifest.instructions, manifest.hidden_tests)) {
        context.addIssue({
          code: "custom",
          path: ["instructions"],
          message: "must not overlap with hidden_tests",
        });
      }
    }
    if (pathsOverlap(manifest.instructions, manifest.starting_point)) {
      context.addIssue({
        code: "custom",
        path: ["instructions"],
        message: "must not overlap with starting_point",
      });
    }
  });

export type TaskManifest = z.infer<typeof taskManifestSchema>;

export interface LoadedArenaTask {
  id: string;
  /** Deterministic SHA-256 hex digest over the entire task folder. */
  version: string;
  dir: string;
  manifest: TaskManifest;
  instructions: string;
  startingPointDir: string;
  /** Null when the task has none. */
  hiddenTestsDir: string | null;
  startingPointFiles: readonly string[];
  hiddenTestFiles: readonly string[];
}

export interface CreatedTaskWorkspace {
  workspaceDir: string;
  initialCommit: string;
  filesCopied: readonly string[];
}

export interface CopiedHiddenTests {
  copiedFiles: readonly string[];
}

interface TreeDirEntry {
  kind: "dir";
  relPath: string;
}

interface TreeFileEntry {
  kind: "file";
  relPath: string;
  executable: boolean;
  content: Buffer;
}

type TreeEntry = TreeDirEntry | TreeFileEntry;

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function formatZodProblems(error: z.ZodError): string[] {
  const problems: string[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        problems.push(`${[...issue.path, key].join(".")}: unknown key`);
      }
    } else {
      problems.push(`${issue.path.join(".") || "(task)"}: ${issue.message}`);
    }
  }
  return problems;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "error";
}

function procPath(dir: FileHandle, name: string): string {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new ArenaTaskError([`unsafe path segment: ${JSON.stringify(name)}`]);
  }
  return `/proc/self/fd/${dir.fd}/${name}`;
}

async function openDirNoFollow(at: string, label: string): Promise<FileHandle> {
  try {
    return await open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") {
      throw new ArenaTaskError([`${label}: symlinks are refused`]);
    }
    if (code === "ENOTDIR") {
      throw new ArenaTaskError([`${label}: must be a directory`]);
    }
    throw new ArenaTaskError([`${label}: cannot open directory (${code})`]);
  }
}

async function readRegularFileFromDir(
  dir: FileHandle,
  name: string,
  label: string,
): Promise<{ content: Buffer; executable: boolean }> {
  let handle: FileHandle;
  try {
    handle = await open(
      procPath(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") {
      throw new ArenaTaskError([`${label}: symlinks are refused`]);
    }
    throw new ArenaTaskError([`${label}: cannot open file (${code})`]);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ArenaTaskError([`${label}: must be a regular file`]);
    }
    if (stats.size > MAX_TASK_FILE_BYTES) {
      throw new ArenaTaskError([
        `${label}: exceeds maximum file size (${MAX_TASK_FILE_BYTES} bytes)`,
      ]);
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(stats.size, 4096), 65_536));
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_TASK_FILE_BYTES) {
        throw new ArenaTaskError([
          `${label}: exceeds maximum file size (${MAX_TASK_FILE_BYTES} bytes)`,
        ]);
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return {
      content: Buffer.concat(chunks, total),
      executable: (stats.mode & 0o111) !== 0,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Walks a directory tree without following any symlinks. Refuses symlinks,
 * special files, `.git` entries, paths escaping the root, and excessive depth
 * or entry counts. Returns all entries sorted by UTF-8 relative POSIX path.
 */
async function collectSafeTree(
  rootDir: string,
  options: { label: string; allowDotGit?: boolean } = { label: "task folder" },
): Promise<TreeEntry[]> {
  const rootHandle = await openDirNoFollow(rootDir, options.label);
  const entries: TreeEntry[] = [];

  async function walk(dir: FileHandle, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_TREE_DEPTH) {
      throw new ArenaTaskError([`${options.label}: directory nesting exceeds ${MAX_TREE_DEPTH}`]);
    }
    const names = (await readdir(`/proc/self/fd/${dir.fd}`)).sort(compareUtf8);
    for (const name of names) {
      if (
        name === "." ||
        name === ".." ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0")
      ) {
        throw new ArenaTaskError([`${options.label}: unsafe entry name "${name}"`]);
      }
      const relPath = relPrefix === "" ? name : `${relPrefix}/${name}`;
      if (!options.allowDotGit && name === ".git") {
        throw new ArenaTaskError([`${options.label}: "${relPath}" must not contain .git`]);
      }
      if (!isSafeTaskRelativePath(relPath)) {
        throw new ArenaTaskError([`${options.label}: unsafe relative path "${relPath}"`]);
      }
      if (entries.length >= MAX_TREE_ENTRIES) {
        throw new ArenaTaskError([`${options.label}: exceeds ${MAX_TREE_ENTRIES} entries`]);
      }

      const target = procPath(dir, name);
      const stats = await lstat(target);
      if (stats.isSymbolicLink()) {
        throw new ArenaTaskError([`${options.label}: symlink refused at "${relPath}"`]);
      }
      if (stats.isDirectory()) {
        entries.push({ kind: "dir", relPath });
        const child = await openDirNoFollow(target, `${options.label} (${relPath})`);
        try {
          await walk(child, relPath, depth + 1);
        } finally {
          await child.close();
        }
      } else if (stats.isFile()) {
        const { content, executable } = await readRegularFileFromDir(
          dir,
          name,
          `${options.label} (${relPath})`,
        );
        entries.push({ kind: "file", relPath, executable, content });
      } else {
        throw new ArenaTaskError([`${options.label}: non-regular file refused at "${relPath}"`]);
      }
    }
  }

  try {
    await walk(rootHandle, "", 0);
  } finally {
    await rootHandle.close();
  }

  entries.sort((a, b) => compareUtf8(a.relPath, b.relPath));
  return entries;
}

/**
 * Deterministic SHA-256 over a task folder's entire collected tree.
 *
 * Framing:
 * - Domain tag: `"holt-arena-task-v1\0"`
 * - Each entry in UTF-8 sorted relative-path order:
 *   - Directory: `"D\0<pathBytesLen>:<pathUtf8>\0"`
 *   - Regular file: `"F\0<pathBytesLen>:<pathUtf8>\0<0|1>\0<contentLen>:<content>\0"`
 */
function hashTreeEntries(entries: readonly TreeEntry[]): string {
  const hash = createHash("sha256");
  hash.update("holt-arena-task-v1\0");
  for (const entry of entries) {
    const pathBuf = Buffer.from(entry.relPath, "utf8");
    if (entry.kind === "dir") {
      hash.update("D\0");
      hash.update(`${pathBuf.length}:`);
      hash.update(pathBuf);
      hash.update("\0");
    } else {
      hash.update("F\0");
      hash.update(`${pathBuf.length}:`);
      hash.update(pathBuf);
      hash.update("\0");
      hash.update(entry.executable ? "1" : "0");
      hash.update("\0");
      hash.update(`${entry.content.length}:`);
      hash.update(entry.content);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

/**
 * Computes the deterministic SHA-256 version digest for a task folder.
 * Refuses symlinks, special files, `.git`, and escaping paths.
 */
export async function hashTaskFolder(taskDir: string): Promise<string> {
  const entries = await collectSafeTree(resolve(taskDir), { label: "task folder" });
  return hashTreeEntries(entries);
}

/** Parses and validates a task manifest object. Unknown fields are rejected. */
export function parseTaskManifest(raw: unknown): TaskManifest {
  const parsed = taskManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ArenaTaskError(formatZodProblems(parsed.error));
  }
  return parsed.data;
}

function decodeUtf8Strict(bytes: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ArenaTaskError([`${label}: must be valid UTF-8`]);
  }
}

/**
 * Loads and validates one Arena task folder, computing its deterministic SHA-256
 * version hash over the entire folder.
 */
export async function loadArenaTask(taskDir: string): Promise<LoadedArenaTask> {
  const resolvedDir = resolve(taskDir);
  const entries = await collectSafeTree(resolvedDir, { label: "task folder" });
  const version = hashTreeEntries(entries);

  const filesByPath = new Map<string, TreeFileEntry>();
  const dirs = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "dir") {
      dirs.add(entry.relPath);
    } else {
      filesByPath.set(entry.relPath, entry);
    }
  }

  const manifestFile = filesByPath.get("task.json");
  if (manifestFile === undefined) {
    throw new ArenaTaskError(["task.json: missing required manifest file"]);
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(decodeUtf8Strict(manifestFile.content, "task.json"));
  } catch (error) {
    if (error instanceof ArenaTaskError) throw error;
    throw new ArenaTaskError(["task.json: not valid JSON"]);
  }
  const manifest = parseTaskManifest(rawManifest);

  const instructionsFile = filesByPath.get(manifest.instructions);
  if (instructionsFile === undefined) {
    throw new ArenaTaskError([`${manifest.instructions}: missing instructions file`]);
  }
  const instructions = decodeUtf8Strict(instructionsFile.content, manifest.instructions);
  if (instructions.trim().length === 0) {
    throw new ArenaTaskError([`${manifest.instructions}: instructions must not be empty`]);
  }

  if (!dirs.has(manifest.starting_point)) {
    throw new ArenaTaskError([`${manifest.starting_point}: missing starting point directory`]);
  }
  if (manifest.hidden_tests !== undefined && !dirs.has(manifest.hidden_tests)) {
    throw new ArenaTaskError([`${manifest.hidden_tests}: missing hidden tests directory`]);
  }

  const filesIn = (folder: string) =>
    [...filesByPath.keys()]
      .filter((path) => path.startsWith(`${folder}/`))
      .map((path) => path.slice(folder.length + 1))
      .sort(compareUtf8);
  const startingPointFiles = filesIn(manifest.starting_point);
  const hiddenTestFiles = manifest.hidden_tests === undefined ? [] : filesIn(manifest.hidden_tests);

  if (startingPointFiles.length === 0) {
    throw new ArenaTaskError([`${manifest.starting_point}: starting point directory is empty`]);
  }
  if (manifest.hidden_tests !== undefined && hiddenTestFiles.length === 0) {
    throw new ArenaTaskError([`${manifest.hidden_tests}: hidden tests directory is empty`]);
  }

  const spSet = new Set(startingPointFiles);
  for (const hiddenFile of hiddenTestFiles) {
    if (spSet.has(hiddenFile)) {
      throw new ArenaTaskError([
        `${manifest.hidden_tests}: file "${hiddenFile}" collides with a file in ${manifest.starting_point}`,
      ]);
    }
  }

  return {
    id: manifest.id,
    version,
    dir: resolvedDir,
    manifest,
    instructions,
    startingPointDir: join(resolvedDir, ...manifest.starting_point.split("/")),
    hiddenTestsDir:
      manifest.hidden_tests === undefined
        ? null
        : join(resolvedDir, ...manifest.hidden_tests.split("/")),
    startingPointFiles,
    hiddenTestFiles,
  };
}

/**
 * Loads every task folder under `tasksRootDir`, sorted by task id.
 * Refuses symlinks in `tasksRootDir`, mismatched folder/id names, and duplicate ids.
 */
export async function loadArenaTasks(tasksRootDir: string): Promise<LoadedArenaTask[]> {
  const resolvedRoot = resolve(tasksRootDir);
  const rootHandle = await openDirNoFollow(resolvedRoot, "tasks root");
  let folderNames: string[];
  try {
    const rawNames = (await readdir(`/proc/self/fd/${rootHandle.fd}`)).sort(compareUtf8);
    folderNames = [];
    for (const name of rawNames) {
      const stats = await lstat(procPath(rootHandle, name));
      if (stats.isSymbolicLink()) {
        throw new ArenaTaskError([`tasks root: symlink refused at "${name}"`]);
      }
      if (stats.isDirectory()) {
        folderNames.push(name);
      }
    }
  } finally {
    await rootHandle.close();
  }

  const tasks: LoadedArenaTask[] = [];
  const seenIds = new Set<string>();
  for (const folder of folderNames) {
    const task = await loadArenaTask(join(resolvedRoot, folder));
    if (task.id !== folder) {
      throw new ArenaTaskError([
        `task folder "${folder}": manifest id "${task.id}" must match folder name`,
      ]);
    }
    if (seenIds.has(task.id)) {
      throw new ArenaTaskError([`duplicate task id "${task.id}"`]);
    }
    seenIds.add(task.id);
    tasks.push(task);
  }
  tasks.sort((a, b) => compareUtf8(a.id, b.id));
  return tasks;
}

/**
 * Refuses a task tree that anyone but this server's user could have changed or read: the check
 * for the owner's own tasks, as the starter tasks are held to being root's.
 */
export async function requirePrivateTaskTree(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new ArenaTaskError(["an own task must be private to Holt"]);
  }
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await requirePrivateTaskTree(join(path, name));
  } else if (!info.isFile() || info.nlink !== 1) {
    throw new ArenaTaskError(["an own task contains an unsupported file"]);
  }
}

/**
 * Walks down from an open root directory fd, verifying every intermediate
 * directory exists as a real directory (not a symlink) or can be created safely,
 * and checks that any existing leaf is neither a symlink, non-regular file, nor
 * a hard link.
 */
async function precheckDestinationFile(
  rootHandle: FileHandle,
  relPath: string,
  label: string,
): Promise<void> {
  const segments = relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
    throw new ArenaTaskError([`${label}: unsafe destination path "${relPath}"`]);
  }
  const openChain: FileHandle[] = [];
  let current = rootHandle;
  try {
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const target = procPath(current, seg);
      try {
        const next = await open(
          target,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        openChain.push(next);
        current = next;
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
          // Remaining subdirectories do not exist yet, so nothing below can be a trap.
          return;
        }
        if (code === "ELOOP") {
          throw new ArenaTaskError([
            `${label}: hostile workspace symlink at "${segments.slice(0, i + 1).join("/")}"`,
          ]);
        }
        if (code === "ENOTDIR") {
          throw new ArenaTaskError([
            `${label}: hostile workspace non-directory at "${segments.slice(0, i + 1).join("/")}"`,
          ]);
        }
        throw new ArenaTaskError([
          `${label}: cannot inspect "${segments.slice(0, i + 1).join("/")}" (${code})`,
        ]);
      }
    }

    const leaf = segments[segments.length - 1]!;
    try {
      const stats = await lstat(procPath(current, leaf));
      if (stats.isSymbolicLink()) {
        throw new ArenaTaskError([`${label}: hostile workspace symlink at "${relPath}"`]);
      }
      if (!stats.isFile()) {
        throw new ArenaTaskError([`${label}: hostile workspace non-regular file at "${relPath}"`]);
      }
      if (stats.nlink > 1) {
        throw new ArenaTaskError([`${label}: hostile workspace hard link at "${relPath}"`]);
      }
    } catch (error) {
      if (error instanceof ArenaTaskError) throw error;
      if (errorCode(error) !== "ENOENT") {
        throw new ArenaTaskError([`${label}: cannot inspect "${relPath}" (${errorCode(error)})`]);
      }
    }
  } finally {
    for (let i = openChain.length - 1; i >= 0; i -= 1) {
      await openChain[i]!.close();
    }
  }
}

/**
 * Writes one file into a directory tree rooted at `rootHandle` using fd-pinned
 * `/proc/self/fd` traversal at every step. Refuses symlinks, non-directories,
 * special files, and hard links.
 */
async function writeFilePinned(
  rootHandle: FileHandle,
  entry: TreeFileEntry,
  options: { label: string; allowReplacePlainFile: boolean },
): Promise<void> {
  const segments = entry.relPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg === ".git")) {
    throw new ArenaTaskError([`${options.label}: unsafe destination path "${entry.relPath}"`]);
  }

  const openChain: FileHandle[] = [];
  let current = rootHandle;
  try {
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const target = procPath(current, seg);
      let next: FileHandle;
      try {
        next = await open(
          target,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT") {
          await mkdir(target, { mode: 0o755 });
          next = await open(
            target,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          );
        } else if (code === "ELOOP") {
          throw new ArenaTaskError([
            `${options.label}: hostile workspace symlink at "${segments.slice(0, i + 1).join("/")}"`,
          ]);
        } else if (code === "ENOTDIR") {
          throw new ArenaTaskError([
            `${options.label}: hostile workspace non-directory at "${segments.slice(0, i + 1).join("/")}"`,
          ]);
        } else {
          throw new ArenaTaskError([
            `${options.label}: cannot open directory "${segments.slice(0, i + 1).join("/")}" (${code})`,
          ]);
        }
      }
      openChain.push(next);
      current = next;
    }

    const leaf = segments[segments.length - 1]!;
    const leafPath = procPath(current, leaf);

    if (options.allowReplacePlainFile) {
      let existingStats: Awaited<ReturnType<typeof lstat>> | undefined;
      try {
        existingStats = await lstat(leafPath);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw new ArenaTaskError([
            `${options.label}: cannot inspect "${entry.relPath}" (${errorCode(error)})`,
          ]);
        }
      }
      if (existingStats !== undefined) {
        if (existingStats.isSymbolicLink()) {
          throw new ArenaTaskError([
            `${options.label}: hostile workspace symlink at "${entry.relPath}"`,
          ]);
        }
        if (!existingStats.isFile()) {
          throw new ArenaTaskError([
            `${options.label}: hostile workspace non-regular file at "${entry.relPath}"`,
          ]);
        }
        if (existingStats.nlink > 1) {
          throw new ArenaTaskError([
            `${options.label}: hostile workspace hard link at "${entry.relPath}"`,
          ]);
        }
        // Unlink only removes the directory entry inside our held-open `current`
        // directory; the subsequent O_CREAT | O_EXCL | O_NOFOLLOW guarantees a fresh inode.
        await unlink(leafPath);
      }
    }

    let fileHandle: FileHandle;
    try {
      fileHandle = await open(
        leafPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        entry.executable ? 0o755 : 0o644,
      );
    } catch (error) {
      const code = errorCode(error);
      throw new ArenaTaskError([`${options.label}: cannot create "${entry.relPath}" (${code})`]);
    }
    try {
      let offset = 0;
      while (offset < entry.content.length) {
        const { bytesWritten } = await fileHandle.write(
          entry.content,
          offset,
          entry.content.length - offset,
          offset,
        );
        offset += bytesWritten;
      }
      await fileHandle.chmod(entry.executable ? 0o755 : 0o644);
    } finally {
      await fileHandle.close();
    }
  } finally {
    for (let i = openChain.length - 1; i >= 0; i -= 1) {
      await openChain[i]!.close();
    }
  }
}

async function runDeterministicGit(cwd: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: cwd,
    LC_ALL: "C",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: FIXED_GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: FIXED_GIT_IDENTITY.email,
    GIT_AUTHOR_DATE: FIXED_GIT_IDENTITY.date,
    GIT_COMMITTER_NAME: FIXED_GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: FIXED_GIT_IDENTITY.email,
    GIT_COMMITTER_DATE: FIXED_GIT_IDENTITY.date,
  };
  const { stdout } = await execFileAsync("git", [...args], { cwd, env });
  return stdout.trim();
}

/**
 * Creates a fresh git workspace at `destDir` containing ONLY the task's starting
 * point (never the hidden tests or reference solutions), and makes a reproducible
 * initial git commit with a fixed identity and date.
 */
export async function createTaskWorkspace(
  task: LoadedArenaTask,
  destDir: string,
): Promise<CreatedTaskWorkspace> {
  const resolvedDest = resolve(destDir);
  const entries = await collectSafeTree(task.startingPointDir, {
    label: `starting point (${basename(task.dir)})`,
  });
  const fileEntries = entries.filter((entry): entry is TreeFileEntry => entry.kind === "file");
  if (fileEntries.length === 0) {
    throw new ArenaTaskError(["starting point contains no files"]);
  }

  // Create `destDir` if missing, or accept an existing empty real directory.
  try {
    await mkdir(resolvedDest, { mode: 0o755 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw new ArenaTaskError([`workspace destination: cannot create (${errorCode(error)})`]);
    }
  }

  const destHandle = await openDirNoFollow(resolvedDest, "workspace destination");
  try {
    const existing = await readdir(`/proc/self/fd/${destHandle.fd}`);
    if (existing.length > 0) {
      throw new ArenaTaskError(["workspace destination must be empty"]);
    }

    // Create directories first so even empty starting-point directories are preserved.
    for (const entry of entries) {
      if (entry.kind !== "dir") continue;
      const segments = entry.relPath.split("/");
      const openChain: FileHandle[] = [];
      let current = destHandle;
      try {
        for (const seg of segments) {
          const target = procPath(current, seg);
          try {
            await mkdir(target, { mode: 0o755 });
          } catch (error) {
            if (errorCode(error) !== "EEXIST") throw error;
          }
          const next = await openDirNoFollow(target, `workspace destination (${entry.relPath})`);
          openChain.push(next);
          current = next;
        }
      } finally {
        for (let i = openChain.length - 1; i >= 0; i -= 1) {
          await openChain[i]!.close();
        }
      }
    }

    for (const fileEntry of fileEntries) {
      await writeFilePinned(destHandle, fileEntry, {
        label: "workspace destination",
        allowReplacePlainFile: false,
      });
    }
  } finally {
    await destHandle.close();
  }

  await runDeterministicGit(resolvedDest, ["init", "--initial-branch=main", "--template="]);
  await runDeterministicGit(resolvedDest, ["config", "core.autocrlf", "false"]);
  await runDeterministicGit(resolvedDest, ["config", "core.filemode", "true"]);
  await runDeterministicGit(resolvedDest, ["config", "commit.gpgsign", "false"]);
  await runDeterministicGit(resolvedDest, ["add", "-A"]);
  await runDeterministicGit(resolvedDest, [
    "commit",
    "--no-verify",
    "--no-gpg-sign",
    "-m",
    "Initial task starting point",
  ]);
  const initialCommit = await runDeterministicGit(resolvedDest, ["rev-parse", "HEAD"]);

  return {
    workspaceDir: resolvedDest,
    initialCommit,
    filesCopied: fileEntries.map((entry) => entry.relPath),
  };
}

/**
 * Copies a task's hidden tests into a finished workspace safely.
 *
 * Refuses if the workspace root or any traversed parent directory is a symlink or
 * non-directory, or if any destination path is a symlink, directory, special file,
 * or hard link. Writes through fd-pinned `/proc/self/fd` handles with `O_NOFOLLOW`
 * and `O_EXCL` so a hostile workspace cannot redirect writes outside itself.
 */
export async function copyHiddenTests(
  task: LoadedArenaTask,
  workspaceDir: string,
): Promise<CopiedHiddenTests> {
  if (task.hiddenTestsDir === null) throw new ArenaTaskError(["the task has no hidden tests"]);
  const resolvedWorkspace = resolve(workspaceDir);
  const entries = await collectSafeTree(task.hiddenTestsDir, {
    label: `hidden tests (${basename(task.dir)})`,
  });
  const fileEntries = entries.filter((entry): entry is TreeFileEntry => entry.kind === "file");
  if (fileEntries.length === 0) {
    throw new ArenaTaskError(["hidden tests directory contains no files"]);
  }

  const rootHandle = await openDirNoFollow(resolvedWorkspace, "finished workspace");
  try {
    // Pre-check every destination path before writing anything so hostile traps
    // fail cleanly without partial copies.
    for (const fileEntry of fileEntries) {
      await precheckDestinationFile(rootHandle, fileEntry.relPath, "copyHiddenTests");
    }

    for (const fileEntry of fileEntries) {
      await writeFilePinned(rootHandle, fileEntry, {
        label: "copyHiddenTests",
        allowReplacePlainFile: true,
      });
    }
  } finally {
    await rootHandle.close();
  }

  return {
    copiedFiles: fileEntries.map((entry) => entry.relPath),
  };
}
