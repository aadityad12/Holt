import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  APPLIER_CONTEXT_LIMIT,
  APPLIER_PROFILE_FILE_BYTES,
  applierDocumentNameSchema,
  type ApplierContextDocument,
  type ApplierContextFlagged,
  type ApplierContextIssue,
} from "@holt/shared";

/** A file as it is on disk; the store knows what it is used for. */
export type LibraryDocument = Omit<ApplierContextDocument, "use">;
export type LibraryEntry = LibraryDocument | Omit<ApplierContextFlagged, "use">;

class FlaggedDocument extends Error {
  constructor(readonly issue: ApplierContextIssue) {
    super(issue);
  }
}

export class ContextLibrary {
  constructor(private readonly root: string) {}

  private ensureDirectory(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error("unsafe context library directory");
    }
  }

  names(): string[] {
    this.ensureDirectory();
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && applierDocumentNameSchema.safeParse(entry.name).success)
      .map(({ name }) => name)
      .sort();
  }

  /**
   * Every library file, each checked on its own: a file that cannot be used is returned
   * flagged with the reason, so one bad file never hides the rest of the library.
   */
  read(): LibraryEntry[] {
    return this.names().flatMap((name, index): LibraryEntry[] => {
      if (index >= APPLIER_CONTEXT_LIMIT) return [{ name, error: "too_many" }];
      try {
        const text = this.readOne(name);
        return text === undefined ? [] : [{ name, text }];
      } catch (error) {
        if (error instanceof FlaggedDocument) return [{ name, error: error.issue }];
        throw error;
      }
    });
  }

  private readOne(name: string): string | undefined {
    const fd = this.open(name);
    if (fd === undefined) return undefined;
    try {
      const bytes = Buffer.alloc(APPLIER_PROFILE_FILE_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length > APPLIER_PROFILE_FILE_BYTES) throw new FlaggedDocument("too_large");
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
      } catch {
        throw new FlaggedDocument("not_utf8");
      }
    } finally {
      closeSync(fd);
    }
  }

  private open(name: string): number | undefined {
    let fd: number;
    try {
      fd = openSync(
        join(this.root, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      // A link swapped in after the listing, or a file holt may not read.
      if (code === "ELOOP" || code === "EACCES" || code === "EPERM") {
        throw new FlaggedDocument("unsafe");
      }
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
        throw new FlaggedDocument("unsafe");
      }
      if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  save(document: LibraryDocument): boolean {
    applierDocumentNameSchema.parse(document.name);
    const names = this.names();
    if (
      Buffer.byteLength(document.text) > APPLIER_PROFILE_FILE_BYTES ||
      (!names.includes(document.name) && names.length >= APPLIER_CONTEXT_LIMIT)
    )
      return false;
    const temp = join(this.root, `.${randomUUID()}.tmp`);
    try {
      const fd = openSync(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        const bytes = Buffer.from(document.text, "utf8");
        let written = 0;
        while (written < bytes.length) written += writeSync(fd, bytes, written);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, join(this.root, document.name));
      this.syncDirectory();
      return true;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  /**
   * Removes one library entry by name. Unlinking only drops the name from holt's own 0700
   * folder, so it is safe for a flagged file too: a hard link elsewhere keeps its data, and
   * a link is removed without being followed. Folders are never removed.
   */
  remove(name: string): boolean {
    applierDocumentNameSchema.parse(name);
    this.ensureDirectory();
    const path = join(this.root, name);
    try {
      if (!lstatSync(path).isFile()) return false;
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    this.syncDirectory();
    return true;
  }

  private syncDirectory(): void {
    const fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
