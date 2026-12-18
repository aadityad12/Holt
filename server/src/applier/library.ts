import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  APPLIER_CONTEXT_LIMIT,
  APPLIER_DOCUMENT_BYTES,
  applierDocumentNameSchema,
  type ApplierContextDocument,
} from "@holt/shared";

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

  read(): ApplierContextDocument[] {
    const names = this.names();
    if (names.length > APPLIER_CONTEXT_LIMIT) throw new Error("too many context documents");
    return names.flatMap((name) => {
      const fd = this.open(name);
      if (fd === undefined) return [];
      try {
        const bytes = Buffer.alloc(APPLIER_DOCUMENT_BYTES + 1);
        let length = 0;
        while (length < bytes.length) {
          const count = readSync(fd, bytes, length, bytes.length - length, null);
          if (count === 0) break;
          length += count;
        }
        if (length > APPLIER_DOCUMENT_BYTES) throw new Error("context document is too large");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
        return [{ name, text }];
      } finally {
        closeSync(fd);
      }
    });
  }

  private open(name: string): number | undefined {
    let fd: number;
    try {
      fd = openSync(
        join(this.root, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
        throw new Error("unsafe context document");
      }
      if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  save(document: ApplierContextDocument): boolean {
    applierDocumentNameSchema.parse(document.name);
    const names = this.names();
    if (
      Buffer.byteLength(document.text) > APPLIER_DOCUMENT_BYTES ||
      (!names.includes(document.name) && names.length >= APPLIER_CONTEXT_LIMIT)
    )
      return false;
    const temp = join(this.root, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, document.text, { mode: 0o600, flag: "wx" });
      renameSync(temp, join(this.root, document.name));
      return true;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  remove(name: string): boolean {
    applierDocumentNameSchema.parse(name);
    this.ensureDirectory();
    const fd = this.open(name);
    if (fd === undefined) return false;
    closeSync(fd);
    rmSync(join(this.root, name));
    return true;
  }
}
