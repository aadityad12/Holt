/**
 * Where the `oss-scout` checkout is. Its guard, its contract and its Worker are
 * the source of truth that the boundary tests run against; Holt keeps no copy
 * of their rules.
 *
 * `OSS_SCOUT_DIR` wins and is never second-guessed. Without it, the folder
 * beside this repository and then `~/oss-scout` are tried.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** True when a run may not go on without the checkout: the boundary gate sets it. */
export const OSS_SCOUT_REQUIRED = process.env["REQUIRE_OSS_SCOUT"] === "1";

const GUARD = join("guard", "guard.py");

function candidates(): string[] {
  const chosen = process.env["OSS_SCOUT_DIR"];
  if (chosen !== undefined && chosen !== "") {
    return [resolve(chosen)];
  }
  return [resolve(REPO_ROOT, "..", "oss-scout"), join(homedir(), "oss-scout")];
}

export function findOssScout(): string | undefined {
  return candidates().find((dir) => existsSync(join(dir, GUARD)));
}

export function requireOssScout(): string {
  const found = findOssScout();
  if (found === undefined) {
    throw new Error(
      `the oss-scout checkout was not found (no guard/guard.py in ${candidates().join(" or ")}); ` +
        "clone aadityad12/oss-scout and point OSS_SCOUT_DIR at it",
    );
  }
  return found;
}
