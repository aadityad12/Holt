import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export function writeAtomic(targetPath, data) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.tmp-${randomUUID()}`);
  writeFileSync(tempPath, data);
  renameSync(tempPath, targetPath);
}

export function createStorage(rootDir, quotaBytes) {
  const absRoot = resolve(rootDir);
  mkdirSync(absRoot, { recursive: true });
  let usedBytes = 0;

  function resolveUserPath(relPath) {
    if (typeof relPath !== "string" || relPath.length === 0) {
      throw new Error("Path must be a non-empty string");
    }
    const target = resolve(absRoot, relPath);
    if (!target.startsWith(absRoot)) {
      throw new Error("Path escapes storage root");
    }
    return target;
  }

  return {
    rootDir: absRoot,

    put(relPath, content) {
      const target = resolveUserPath(relPath);
      const byteSize = typeof content === "string" ? content.length : content.length;
      if (usedBytes + byteSize > quotaBytes) {
        throw new Error("Storage quota exceeded");
      }
      writeAtomic(target, content);
      usedBytes += byteSize;
      return { path: relPath, size: byteSize, usedBytes };
    },

    get(relPath) {
      const target = resolveUserPath(relPath);
      if (!existsSync(target)) return null;
      return readFileSync(target);
    },

    remove(relPath) {
      const target = resolveUserPath(relPath);
      if (!existsSync(target)) return false;
      const stats = statSync(target);
      unlinkSync(target);
      usedBytes = Math.max(0, usedBytes - stats.size);
      return true;
    },

    getUsedBytes() {
      return usedBytes;
    },
  };
}
