import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseDashboardJson, type DashboardPayload } from "@holt/shared";
import { MAX_DASHBOARD_BYTES, readBoundedFile } from "./dashboard-file.js";

/** The last accepted `dashboard.json` and its commit, under `data_dir`. */
export const LAST_GOOD_FILE = "dashboard-last-good.json";

/** The dashboard's own bytes, and room for the wrapper around them. */
const MAX_LAST_GOOD_BYTES = MAX_DASHBOARD_BYTES + 1024;

const COMMIT_RE = /^[0-9a-f]{40,64}$/;

export interface LastGood {
  commit: string;
  data: DashboardPayload;
}

export interface AcceptedFile {
  commit: string;
  /** The text of an accepted `dashboard.json`, already parsed as JSON. */
  rawJson: string;
}

/**
 * Writes the file whole or not at all: a temporary file, synced, then renamed.
 * The text is embedded as it is, not serialised again, which could make it
 * longer than the limit it is read with.
 */
export async function writeLastGood(
  dataDir: string,
  { commit, rawJson }: AcceptedFile,
): Promise<void> {
  const path = join(dataDir, LAST_GOOD_FILE);
  const temporary = `${path}.tmp`;
  // One sync runs at a time, so a file already there was left by a crash.
  await rm(temporary, { force: true });
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`{"commit":${JSON.stringify(commit)},"payload":${rawJson}}`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The saved data, or undefined when there is none this Holt can use. Never throws. */
export async function readLastGood(dataDir: string): Promise<LastGood | undefined> {
  const file = await readBoundedFile(
    join(dataDir, LAST_GOOD_FILE),
    MAX_LAST_GOOD_BYTES,
    LAST_GOOD_FILE,
  );
  if (file.state !== "ok") {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    return undefined;
  }
  const { commit, payload } = (raw ?? {}) as { commit?: unknown; payload?: unknown };
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) {
    return undefined;
  }
  const parsed = parseDashboardJson(payload);
  return parsed.ok ? { commit, data: parsed.data } : undefined;
}
