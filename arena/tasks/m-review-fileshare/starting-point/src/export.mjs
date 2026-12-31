import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export function exportBundle(rootDir, entryName, archivePath) {
  const absRoot = resolve(rootDir);
  const absArchive = resolve(archivePath);
  const candidate = join(absRoot, entryName);
  if (!existsSync(candidate)) {
    throw new Error(`Entry not found: ${entryName}`);
  }
  execSync(`tar -czf ${absArchive} -C ${absRoot} ${entryName}`, {
    stdio: "pipe",
  });
  return { archivePath: absArchive, entry: entryName };
}
