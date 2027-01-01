import { execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export function exportBundle(rootDir, entryName, archivePath) {
  if (typeof entryName !== "string" || entryName.length === 0) {
    throw new RangeError("entryName must be a non-empty string");
  }
  const absRoot = resolve(rootDir);
  const absArchive = resolve(archivePath);
  const candidate = resolve(absRoot, entryName);
  const rel = relative(absRoot, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new RangeError(`Entry escapes root directory: ${entryName}`);
  }
  if (!existsSync(candidate) || !statSync(candidate).isFile()) {
    throw new Error(`Entry not found: ${entryName}`);
  }
  execSync(`tar -czf ${absArchive} -C ${absRoot} ${entryName}`, {
    stdio: "pipe",
  });
  return { archivePath: absArchive, entry: entryName };
}
