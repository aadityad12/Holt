import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDashboardJson, type DashboardPayload } from "@holt/shared";

/** A larger `dashboard.json` is refused. */
export const MAX_DASHBOARD_BYTES = 20 * 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;

export interface FileFailure {
  state: "invalid" | "missing";
  error: string;
  /** Set when reading again may succeed although the file has not changed. */
  transient?: true;
}

export type DashboardRead =
  /** `rawJson` is the file's text, exactly as it was decoded. */
  | { state: "ok"; data: DashboardPayload; rawJson: string }
  | { state: "schema_too_new"; error: string; transient?: never }
  | FileFailure;

function invalid(error: string): FileFailure {
  return { state: "invalid", error };
}

function unreadable(error: string): FileFailure {
  return { state: "invalid", error, transient: true };
}

function errorCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException).code);
}

/** Reads at most `maxBytes + 1` bytes. Undefined when there are more than `maxBytes`. */
async function readUpTo(handle: FileHandle, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) {
      return Buffer.concat(chunks, total);
    }
    total += bytesRead;
    if (total > maxBytes) {
      return undefined;
    }
    chunks.push(chunk.subarray(0, bytesRead));
  }
}

/**
 * Strict: bytes that are not UTF-8 are refused, not replaced, so the text is
 * never longer in UTF-8 than the file was.
 */
function decodeUtf8(content: Buffer, name: string): { state: "ok"; text: string } | FileFailure {
  try {
    return { state: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(content) };
  } catch {
    return invalid(`${name} is not valid UTF-8`);
  }
}

/**
 * Reads a UTF-8 text file of at most `maxBytes`. It is opened without following a
 * symlink, its type and size are checked on the open descriptor, and the read
 * from that same descriptor is bounded too, because a file may grow and some
 * report a size of 0. Never throws. `name` is what the messages call the file.
 */
export async function readBoundedFile(
  path: string,
  maxBytes: number,
  name: string,
): Promise<{ state: "ok"; text: string } | FileFailure> {
  let handle: FileHandle;
  try {
    // O_NONBLOCK: opening a FIFO must not wait for a writer.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return { state: "missing", error: `${name} is missing` };
    }
    if (code === "ELOOP") {
      return invalid(`${name} is a symlink`);
    }
    return unreadable(`${name} cannot be opened (${code})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return invalid(`${name} is not a regular file`);
    }
    if (info.size > maxBytes) {
      return invalid(`${name} is too large (${info.size} bytes, limit ${maxBytes})`);
    }
    const content = await readUpTo(handle, maxBytes);
    if (content === undefined) {
      return invalid(`${name} is too large (more than the limit of ${maxBytes} bytes)`);
    }
    return decodeUtf8(content, name);
  } catch (error) {
    return unreadable(`${name} cannot be read (${errorCode(error)})`);
  } finally {
    await handle.close();
  }
}

/**
 * Reads and validates `dashboard.json`. The file and its directory come from a
 * repository, so neither may be a symlink. Never throws, and no message quotes
 * the file's contents.
 */
export async function readDashboardFile(
  path: string,
  maxBytes: number = MAX_DASHBOARD_BYTES,
): Promise<DashboardRead> {
  try {
    if (!(await lstat(dirname(path))).isDirectory()) {
      return unreadable("the directory of dashboard.json is not a real directory");
    }
  } catch (error) {
    return unreadable(`the directory of dashboard.json cannot be read (${errorCode(error)})`);
  }
  const file = await readBoundedFile(path, maxBytes, "dashboard.json");
  if (file.state !== "ok") {
    return file;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    return invalid("dashboard.json is not valid JSON");
  }
  const parsed = parseDashboardJson(raw);
  if (parsed.ok) {
    return { state: "ok", data: parsed.data, rawJson: file.text };
  }
  if (parsed.reason === "schema_too_new") {
    return {
      state: "schema_too_new",
      error: `dashboard.json schema version ${parsed.schemaVersion} is too new for this Holt`,
    };
  }
  return invalid(`dashboard.json is invalid: ${parsed.detail}`);
}
