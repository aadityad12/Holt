/**
 * Copies one item's briefing out of the scout data copy for the agent to read.
 * Only the files a session needs are copied: `briefing.json` and the files
 * beside it that the scout writes for the item. `state.json`, and anything
 * outside the item's folder, is never copied. Nothing is followed through a
 * symlink, in the source or in the target.
 */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isValidScoutSlug } from "@holt/shared";
import { readBoundedFile } from "../scout/dashboard-file.js";

/** Always copied; a briefing without it is refused. */
export const BRIEFING_FILE = "briefing.json";
/** Copied when present. */
export const OPTIONAL_BRIEFING_FILES: readonly string[] = ["draft.patch", "pr.json", "post.md"];
export const FOLLOWUPS_DIR = "followups";

export const MAX_BRIEFING_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_FOLLOWUP_FILES = 100;

const FOLLOWUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** Group-readable: the folder is setgid, so the group is agent's. */
const FILE_MODE = 0o640;
const DIRECTORY_MODE = 0o750;

export type BriefingErrorStatus = 400 | 404 | 500;

/** A briefing that cannot be exported. The message is safe to show. */
export class BriefingError extends Error {
  override readonly name = "BriefingError";

  constructor(
    readonly status: BriefingErrorStatus,
    message: string,
  ) {
    super(message);
  }
}

export interface BriefingExport {
  /** The exported folder, `<destRoot>/<slug>`. */
  dir: string;
  /** Paths of the copied files, relative to `dir`. */
  files: string[];
}

export interface BriefingExporter {
  export(slug: string): Promise<BriefingExport>;
}

/** True for a slug that names one folder, and nothing that could name another. */
export function isExportableSlug(slug: unknown): slug is string {
  return (
    typeof slug === "string" &&
    isValidScoutSlug(slug) &&
    !slug.includes("..") &&
    !slug.startsWith(".") &&
    !/[/\\]/.test(slug)
  );
}

async function realDirectory(path: string, what: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new BriefingError(404, `${what} does not exist`);
    }
    throw new BriefingError(500, `${what} cannot be read`);
  }
  if (!info.isDirectory()) {
    throw new BriefingError(400, `${what} is not a real directory`);
  }
}

interface FileCopy {
  path: string;
  text: string;
}

async function readFileOf(
  directory: string,
  name: string,
  shown: string,
  required: boolean,
): Promise<FileCopy | undefined> {
  const read = await readBoundedFile(join(directory, name), MAX_BRIEFING_FILE_BYTES, shown);
  if (read.state === "ok") {
    return { path: shown, text: read.text };
  }
  if (read.state === "missing") {
    if (required) {
      throw new BriefingError(404, `the item has no ${shown}`);
    }
    return undefined;
  }
  throw new BriefingError(400, read.error);
}

async function readFollowups(directory: string): Promise<FileCopy[]> {
  const path = join(directory, FOLLOWUPS_DIR);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return [];
    }
    throw new BriefingError(500, `${FOLLOWUPS_DIR} cannot be read`);
  }
  if (!info.isDirectory()) {
    throw new BriefingError(400, `${FOLLOWUPS_DIR} is not a real directory`);
  }
  const names = (await readdir(path)).sort();
  if (names.length > MAX_FOLLOWUP_FILES) {
    throw new BriefingError(400, `${FOLLOWUPS_DIR} holds more than ${MAX_FOLLOWUP_FILES} files`);
  }
  const files: FileCopy[] = [];
  for (const name of names) {
    if (!FOLLOWUP_NAME.test(name)) {
      throw new BriefingError(400, `${FOLLOWUPS_DIR} holds a file with an unusable name`);
    }
    const copy = await readFileOf(path, name, `${FOLLOWUPS_DIR}/${name}`, true);
    files.push(copy!);
  }
  return files;
}

async function writeFileOf(root: string, copy: FileCopy): Promise<void> {
  const handle = await open(
    join(root, copy.path),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    FILE_MODE,
  );
  try {
    await handle.writeFile(copy.text);
    // The service's umask would have removed the group's read.
    await handle.chmod(FILE_MODE);
  } finally {
    await handle.close();
  }
}

/**
 * Exports the item's briefing folder: `<sourceRoot>/<slug>` to
 * `<destRoot>/<slug>`, which is replaced whole. The copy is made beside the
 * target and moved into place, so an agent never reads half of it.
 */
export async function exportBriefing(
  slug: string,
  options: { sourceRoot: string; destRoot: string },
): Promise<BriefingExport> {
  if (!isExportableSlug(slug)) {
    throw new BriefingError(400, "bad briefing name");
  }
  const { sourceRoot, destRoot } = options;
  await realDirectory(sourceRoot, "the scout's briefings folder");
  await realDirectory(destRoot, "the briefings folder");
  const source = join(sourceRoot, slug);
  await realDirectory(source, "the item's briefing folder");

  const copies: FileCopy[] = [];
  copies.push((await readFileOf(source, BRIEFING_FILE, BRIEFING_FILE, true))!);
  for (const name of OPTIONAL_BRIEFING_FILES) {
    const copy = await readFileOf(source, name, name, false);
    if (copy !== undefined) {
      copies.push(copy);
    }
  }
  const followups = await readFollowups(source);
  copies.push(...followups);

  const target = join(destRoot, slug);
  const staging = await mkdtemp(join(destRoot, `.${slug}.`));
  try {
    if (followups.length > 0) {
      await mkdir(join(staging, FOLLOWUPS_DIR), { mode: DIRECTORY_MODE });
    }
    for (const copy of copies) {
      await writeFileOf(staging, copy);
    }
    await chmod(staging, DIRECTORY_MODE);
    if (followups.length > 0) {
      await chmod(join(staging, FOLLOWUPS_DIR), DIRECTORY_MODE);
    }
    // A symlink put at the target is removed itself, never followed.
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof BriefingError) {
      throw error;
    }
    throw new BriefingError(500, "the briefing could not be exported");
  }
  return { dir: target, files: copies.map((copy) => copy.path) };
}

/** An exporter reading from the scout data copy and writing to `briefings_dir`. */
export function createBriefingExporter(options: {
  sourceRoot: string;
  destRoot: string;
}): BriefingExporter {
  return { export: (slug) => exportBriefing(slug, options) };
}
