import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { parseDashboardJson, type DashboardPayload } from "@holt/shared";

/** A larger `dashboard.json` is refused without being read. */
export const MAX_DASHBOARD_BYTES = 20 * 1024 * 1024;

export type DashboardRead =
  | { state: "ok"; data: DashboardPayload }
  | { state: "schema_too_new" | "invalid" | "missing"; error: string };

function invalid(error: string): DashboardRead {
  return { state: "invalid", error };
}

/**
 * Reads and validates `dashboard.json`. The file comes from a repository, so it
 * is opened without following a symlink, and its type and size are checked on
 * the open descriptor before anything is read from that same descriptor. Never
 * throws, and no message quotes the file's contents.
 */
export async function readDashboardFile(
  path: string,
  maxBytes: number = MAX_DASHBOARD_BYTES,
): Promise<DashboardRead> {
  let handle: FileHandle;
  try {
    // O_NONBLOCK: opening a FIFO must not wait for a writer.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { state: "missing", error: "dashboard.json is missing" };
    }
    if (code === "ELOOP") {
      return invalid("dashboard.json is a symlink");
    }
    return invalid(`dashboard.json cannot be opened (${String(code)})`);
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return invalid("dashboard.json is not a regular file");
    }
    if (info.size > maxBytes) {
      return invalid(`dashboard.json is too large (${info.size} bytes, limit ${maxBytes})`);
    }
    text = await handle.readFile("utf8");
  } catch (error) {
    return invalid(
      `dashboard.json cannot be read (${String((error as NodeJS.ErrnoException).code)})`,
    );
  } finally {
    await handle.close();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return invalid("dashboard.json is not valid JSON");
  }
  const parsed = parseDashboardJson(raw);
  if (parsed.ok) {
    return { state: "ok", data: parsed.data };
  }
  if (parsed.reason === "schema_too_new") {
    return {
      state: "schema_too_new",
      error: `dashboard.json schema version ${parsed.schemaVersion} is too new for this Holt`,
    };
  }
  return invalid(`dashboard.json is invalid: ${parsed.detail}`);
}
