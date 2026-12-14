/**
 * Copies one item's briefing out of the scout data copy for the agent to read.
 * Only the files a session needs are copied: `briefing.json` and the files
 * beside it that the scout writes for the item. `state.json`, and anything
 * outside the item's folder, is never copied. Nothing is followed through a
 * symlink, in the source or in the target.
 */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isValidScoutSlug, resolveProjectMode, type SessionMode } from "@holt/shared";
import { readBoundedFile } from "../scout/dashboard-file.js";

/** Always copied; a briefing without it is refused. */
export const BRIEFING_FILE = "briefing.json";
/** Copied when present, for every mode. */
export const OPTIONAL_BRIEFING_FILES: readonly string[] = ["post.md"];
/**
 * Copied when present, for a `draft` project only: what the agent wrote for
 * someone else to send. A `pair` or `own` session never gets them.
 */
export const DRAFT_ONLY_BRIEFING_FILES: readonly string[] = ["draft.patch", "pr.json"];
/** In a follow-up folder, a patch the agent wrote: for `draft` only. */
const PATCH_FILE = /\.(?:patch|diff)$/i;
export const FOLLOWUPS_DIR = "followups";

export const MAX_BRIEFING_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_BRIEFING_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_FOLLOWUP_FILES = 100;

const FOLLOWUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
/** What `mkdtemp` leaves beside the target: `.<slug>.XXXXXX`. */
const STAGING_NAME = /^\.[A-Za-z0-9][A-Za-z0-9_.-]*__[0-9]+\.[A-Za-z0-9]{6}$/;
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

interface FileCopy {
  path: string;
  text: string;
}

/**
 * A briefing read and checked, not yet written. `mode` is the one in the
 * `briefing.json` that `files` holds: the bytes the agent will see.
 */
export interface BriefingBundle {
  slug: string;
  mode: SessionMode;
  /** The `briefing.json` text, as exported. */
  briefing: Readonly<Record<string, unknown>>;
  /** Paths relative to the exported folder. */
  files: readonly string[];
  /** @internal */
  copies: readonly FileCopy[];
}

export interface BriefingExport {
  /** The exported folder, `<destRoot>/<slug>`. */
  dir: string;
  /** Paths of the copied files, relative to `dir`. */
  files: string[];
}

export interface BriefingExporter {
  /** Reads and checks the briefing. Nothing is written. */
  read(slug: string): Promise<BriefingBundle>;
  /** Writes what `read` returned, replacing the folder of the slug whole. */
  write(bundle: BriefingBundle): Promise<BriefingExport>;
  /** Removes the exported folder of `slug`, as after a start that did not go on. */
  discard(slug: string): Promise<void>;
  /** Removes the staging folders an interrupted export left. */
  cleanup(): Promise<void>;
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

async function realDirectory(path: string, what: string): Promise<{ dev: number; ino: number }> {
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
  return { dev: info.dev, ino: info.ino };
}

/** A folder swapped for another, or for a link, while it was being read. */
async function sameDirectory(
  path: string,
  before: { dev: number; ino: number },
  what: string,
): Promise<void> {
  const after = await realDirectory(path, what);
  if (after.dev !== before.dev || after.ino !== before.ino) {
    throw new BriefingError(400, `${what} changed while it was read`);
  }
}

/** The running total of the bytes read, so one briefing cannot fill the memory. */
class Budget {
  private used = 0;

  take(text: string): void {
    this.used += Buffer.byteLength(text);
    if (this.used > MAX_BRIEFING_TOTAL_BYTES) {
      throw new BriefingError(400, "the briefing is too large");
    }
  }
}

async function readFileOf(
  directory: string,
  name: string,
  shown: string,
  required: boolean,
  budget: Budget,
): Promise<FileCopy | undefined> {
  const read = await readBoundedFile(join(directory, name), MAX_BRIEFING_FILE_BYTES, shown);
  if (read.state === "ok") {
    budget.take(read.text);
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

/**
 * The scout's `mode_of`, strictly: no `mode` is `draft`, the older `guide` is
 * `pair`, and anything but a string that names a mode is refused.
 */
function modeOfBriefing(briefing: Record<string, unknown>): SessionMode {
  if (!("mode" in briefing)) {
    return "draft";
  }
  const raw = briefing["mode"];
  if (typeof raw !== "string") {
    // `null` and every other non-string: the scout would read them as `draft`, but
    // a briefing that says nothing sensible must not decide what an agent may do.
    const reason = raw === null ? "unknown project mode null" : resolveProjectMode(raw);
    throw new BriefingError(400, typeof reason === "string" ? reason : unknownReason(reason));
  }
  const resolved = resolveProjectMode(raw);
  if (!resolved.ok) {
    throw new BriefingError(400, resolved.reason);
  }
  return resolved.mode;
}

function unknownReason(result: ReturnType<typeof resolveProjectMode>): string {
  return result.ok ? "unknown project mode" : result.reason;
}

function parseBriefing(copy: FileCopy): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(copy.text);
  } catch {
    throw new BriefingError(400, `${BRIEFING_FILE} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BriefingError(400, `${BRIEFING_FILE} is not an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * `followups/<YYYY-MM-DD>/followup.json` and the files beside it, as the scout
 * writes them. Folders at most one level deep, regular files only, never
 * `state.json`. A `pair` or `own` session gets no patch.
 */
async function readFollowups(
  directory: string,
  mode: SessionMode,
  budget: Budget,
): Promise<FileCopy[]> {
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
  const files: FileCopy[] = [];
  let count = 0;
  async function visit(
    dir: string,
    relative: string,
    depth: number,
    before: { dev: number; ino: number },
  ): Promise<void> {
    const names = (await readdir(dir)).sort();
    await sameDirectory(dir, before, relative);
    for (const name of names) {
      if (!FOLLOWUP_NAME.test(name) || name === "state.json") {
        throw new BriefingError(400, `${FOLLOWUPS_DIR} holds an unusable name`);
      }
      if (++count > MAX_FOLLOWUP_FILES) {
        throw new BriefingError(
          400,
          `${FOLLOWUPS_DIR} holds more than ${MAX_FOLLOWUP_FILES} entries`,
        );
      }
      const child = join(dir, name);
      const childInfo = await lstat(child);
      if (childInfo.isDirectory()) {
        if (depth >= 1) {
          throw new BriefingError(400, `${FOLLOWUPS_DIR} is too deeply nested`);
        }
        await visit(child, `${relative}/${name}`, depth + 1, {
          dev: childInfo.dev,
          ino: childInfo.ino,
        });
      } else if (mode !== "draft" && PATCH_FILE.test(name)) {
        continue;
      } else {
        // Not a regular file, a link included: refused by the read.
        const copy = await readFileOf(dir, name, `${relative}/${name}`, true, budget);
        files.push(copy!);
      }
    }
  }
  await visit(path, FOLLOWUPS_DIR, 0, { dev: info.dev, ino: info.ino });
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

export interface BriefingOptions {
  sourceRoot: string;
  destRoot: string;
  /**
   * Runs the read while the scout copy is not being changed (`ScoutSync.withCopy`).
   * Without it, the read is not coordinated with a sync.
   */
  withCopy?: <T>(read: () => Promise<T>) => Promise<T>;
}

/**
 * Reads the item's briefing folder `<sourceRoot>/<slug>` and checks it:
 * `briefing.json` first, whose mode decides which of the other files are read.
 */
export async function readBriefing(
  slug: string,
  options: Pick<BriefingOptions, "sourceRoot" | "withCopy">,
): Promise<BriefingBundle> {
  if (!isExportableSlug(slug)) {
    throw new BriefingError(400, "bad briefing name");
  }
  const read = async (): Promise<BriefingBundle> => {
    await realDirectory(options.sourceRoot, "the scout's briefings folder");
    const source = join(options.sourceRoot, slug);
    const before = await realDirectory(source, "the item's briefing folder");
    const budget = new Budget();
    const first = (await readFileOf(source, BRIEFING_FILE, BRIEFING_FILE, true, budget))!;
    const briefing = parseBriefing(first);
    const mode = modeOfBriefing(briefing);
    const copies: FileCopy[] = [first];
    const names =
      mode === "draft"
        ? [...DRAFT_ONLY_BRIEFING_FILES, ...OPTIONAL_BRIEFING_FILES]
        : OPTIONAL_BRIEFING_FILES;
    for (const name of names) {
      const copy = await readFileOf(source, name, name, false, budget);
      if (copy !== undefined) {
        copies.push(copy);
      }
    }
    copies.push(...(await readFollowups(source, mode, budget)));
    await sameDirectory(source, before, "the item's briefing folder");
    return { slug, mode, briefing, files: copies.map((copy) => copy.path), copies };
  };
  return options.withCopy === undefined ? read() : options.withCopy(read);
}

/**
 * Writes the bundle to `<destRoot>/<slug>`, which is replaced whole. The copy
 * is made beside the target and moved into place, so an agent never reads
 * half of it.
 */
export async function writeBriefing(
  bundle: BriefingBundle,
  options: Pick<BriefingOptions, "destRoot">,
): Promise<BriefingExport> {
  const { slug, copies } = bundle;
  if (!isExportableSlug(slug)) {
    throw new BriefingError(400, "bad briefing name");
  }
  const { destRoot } = options;
  await realDirectory(destRoot, "the briefings folder");
  const target = join(destRoot, slug);
  const staging = await mkdtemp(join(destRoot, `.${slug}.`));
  try {
    for (const copy of copies) {
      await mkdir(dirname(join(staging, copy.path)), { recursive: true, mode: DIRECTORY_MODE });
      await writeFileOf(staging, copy);
    }
    // Every folder, the setgid one the group can read.
    const folders = new Set<string>([staging]);
    for (const copy of copies) {
      for (let dir = dirname(join(staging, copy.path)); dir !== staging; dir = dirname(dir)) {
        folders.add(dir);
      }
    }
    for (const folder of folders) {
      await chmod(folder, DIRECTORY_MODE);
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
  return { dir: target, files: [...bundle.files] };
}

/** Reads, then writes: the whole export in one call. */
export async function exportBriefing(
  slug: string,
  options: BriefingOptions,
): Promise<BriefingExport & { mode: SessionMode }> {
  const bundle = await readBriefing(slug, options);
  return { ...(await writeBriefing(bundle, options)), mode: bundle.mode };
}

/** Removes the `.<slug>.XXXXXX` folders an interrupted export left in `destRoot`. */
export async function cleanStaging(destRoot: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(destRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!STAGING_NAME.test(name)) {
      continue;
    }
    const path = join(destRoot, name);
    try {
      if ((await lstat(path)).isDirectory()) {
        await rm(path, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Left for the next start.
    }
  }
  return removed;
}

/** An exporter reading from the scout data copy and writing to `briefings_dir`. */
export function createBriefingExporter(options: BriefingOptions): BriefingExporter {
  return {
    read: (slug) => readBriefing(slug, options),
    write: (bundle) => writeBriefing(bundle, options),
    async discard(slug) {
      if (isExportableSlug(slug)) {
        await rm(join(options.destRoot, slug), { recursive: true, force: true });
      }
    },
    async cleanup() {
      await cleanStaging(options.destRoot);
    },
  };
}
