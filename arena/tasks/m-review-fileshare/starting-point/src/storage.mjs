import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export function writeAtomic(targetPath, data) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tempPath, data);
    renameSync(tempPath, targetPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function measureDirectoryBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".tmp-")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += measureDirectoryBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

export function createStorage(rootDir, quotaBytes) {
  const absRoot = resolve(rootDir);
  mkdirSync(absRoot, { recursive: true });
  let usedBytes = measureDirectoryBytes(absRoot);

  function resolveUserPath(relPath) {
    if (typeof relPath !== "string" || relPath.length === 0) {
      throw new RangeError("Path must be a non-empty string");
    }
    const target = resolve(absRoot, relPath);
    if (!target.startsWith(absRoot)) {
      throw new RangeError("Path escapes storage root");
    }
    return target;
  }

  return {
    rootDir: absRoot,

    has(relPath) {
      const target = resolveUserPath(relPath);
      return existsSync(target) && statSync(target).isFile();
    },

    put(relPath, content) {
      if (typeof content !== "string" && !Buffer.isBuffer(content)) {
        throw new TypeError("Content must be a string or Buffer");
      }
      const target = resolveUserPath(relPath);
      const byteSize = Buffer.isBuffer(content)
        ? content.length
        : Buffer.byteLength(content, "utf8");
      if (usedBytes + byteSize > quotaBytes) {
        throw new RangeError("Storage quota exceeded");
      }
      writeAtomic(target, content);
      usedBytes += byteSize;
      return { path: relPath, size: byteSize, usedBytes };
    },

    get(relPath) {
      const target = resolveUserPath(relPath);
      if (!existsSync(target) || !statSync(target).isFile()) return null;
      return readFileSync(target);
    },

    remove(relPath) {
      const target = resolveUserPath(relPath);
      if (!existsSync(target) || !statSync(target).isFile()) return false;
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
