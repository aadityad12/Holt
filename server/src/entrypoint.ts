import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** True when this module is the script node was started with (also through a bin symlink). */
export function isEntrypoint(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (script === undefined) {
    return false;
  }
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
