/**
 * The redacted transcript archive under `<archive_dir>/<yyyy>/<id8>.log.gz`,
 * mode 0600. Reads refuse a symlink and stop once the uncompressed text
 * passes a fixed bound.
 */
import { constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { gzip, gunzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** The most bytes a raw transcript may be, and the most its archive may expand to. */
export const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

const GZIP_NAME = /^[0-9a-f]{8}\.log\.gz$/;

const TRUNCATED = Buffer.from("\n[truncated]\n", "utf8");

/** `bytes`, cut between two characters and marked when over the bound. */
function bounded(bytes: Buffer): Buffer {
  if (bytes.length <= MAX_TRANSCRIPT_BYTES) {
    return bytes;
  }
  let end = MAX_TRANSCRIPT_BYTES - TRUNCATED.length;
  // Back to the first byte of the character the cut would fall inside.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return Buffer.concat([bytes.subarray(0, end), TRUNCATED]);
}

export class ArchiveError extends Error {
  override readonly name = "ArchiveError";
}

/** Eight hex digits of a `holt-` session id, or undefined. */
export function transcriptKey(sessionId: string): string | undefined {
  const match = /^holt-([0-9a-f]{8})$/.exec(sessionId);
  return match?.[1];
}

/**
 * Writes `text` as gzip, atomically, mode 0600. The year directory is 0700.
 * Returns the path of the archive.
 */
export async function writeTranscriptArchive(
  archiveDir: string,
  sessionId: string,
  text: string,
  now: Date,
): Promise<string> {
  const id8 = transcriptKey(sessionId);
  if (id8 === undefined) {
    throw new ArchiveError("bad session id");
  }
  const bytes = bounded(Buffer.from(text, "utf8"));
  const year = String(now.getUTCFullYear());
  if (!/^\d{4}$/.test(year)) {
    throw new ArchiveError("bad archive year");
  }
  const root = resolve(archiveDir);
  const dir = join(root, year);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmodDir(root);
  await chmodDir(dir);
  const dest = join(dir, `${id8}.log.gz`);
  const tmp = join(dir, `.${id8}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const gz = await gzipAsync(bytes, { level: 9 });
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(gz);
    await handle.chmod(0o600);
    // The raw file is deleted next, so this copy has to be on the disk.
    await handle.sync();
    await handle.close();
    await rename(tmp, dest);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true });
    throw error;
  }
  return dest;
}

async function chmodDir(path: string): Promise<void> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
}

/** True when `stored` is a regular archive file inside `archiveDir`. */
export function isArchivePath(archiveDir: string, stored: string): boolean {
  if (!stored.startsWith("/")) {
    return false;
  }
  const root = resolve(archiveDir);
  const target = resolve(stored);
  if (stored !== target || !target.startsWith(root + sep)) {
    return false;
  }
  const dir = dirname(target);
  return dirname(dir) === root && /^\d{4}$/.test(basename(dir)) && GZIP_NAME.test(basename(target));
}

/**
 * The uncompressed text of an archive, or undefined when the file is not a
 * regular file inside the archive directory. A symlink is refused.
 */
export async function readTranscriptArchive(
  archiveDir: string,
  stored: string,
): Promise<string | undefined> {
  if (!isArchivePath(archiveDir, stored)) {
    return undefined;
  }
  let handle;
  let yearHandle;
  try {
    yearHandle = await open(
      dirname(stored),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    handle = await open(stored, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    await yearHandle?.close();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES + 65536) {
      return undefined;
    }
    const gz = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < gz.length) {
      const read = await handle.read(gz, offset, gz.length - offset, offset);
      if (read.bytesRead === 0) {
        break;
      }
      offset += read.bytesRead;
    }
    let text: string;
    try {
      const plain = await gunzipAsync(gz.subarray(0, offset), {
        maxOutputLength: MAX_TRANSCRIPT_BYTES,
      });
      text = plain.toString("utf8");
    } catch {
      return undefined;
    }
    return text;
  } finally {
    await handle.close();
    await yearHandle.close();
  }
}

/** Whether the stored path is a regular file now. A symlink does not count. */
export async function archiveExists(archiveDir: string, stored: string | null): Promise<boolean> {
  if (stored === null || !isArchivePath(archiveDir, stored)) {
    return false;
  }
  try {
    const year = await lstat(dirname(stored));
    const info = await lstat(stored);
    return year.isDirectory() && !year.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}
