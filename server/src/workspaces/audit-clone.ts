/**
 * A read-only scan of one clone for git traps. The `agent` user can write
 * inside `.git/`, and git runs programs from hooks and from some settings when
 * the owner works there. See docs/operations.md, "Workspaces".
 *
 * git is never run: the files are read directly, so nothing in the clone is
 * evaluated. No symlink is followed. What cannot be checked is a finding, so an
 * empty list means everything was read and nothing was found. The result is
 * about the clone as it was when it was read.
 */
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AuditFinding, AuditFindingKind } from "@holt/shared";
import { redactText } from "../redact.js";
import { configKey, parseGitConfig, type ConfigEntry } from "./git-config.js";

/** git itself follows 10. Anything deeper than this is reported instead. */
export const MAX_INCLUDE_DEPTH = 8;
export const MAX_INCLUDES = 100;
const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_FINDINGS = 200;
const DEFAULT_MAX_ENTRIES = 1_000_000;

const MAX_PATH_CHARS = 1000;
const MAX_KEY_CHARS = 200;
const MAX_VALUE_CHARS = 120;

export interface AuditCloneOptions {
  /** The most files and folders looked at while searching for nested repositories. */
  maxEntries?: number;
}

export interface CloneAudit {
  findings: AuditFinding[];
}

/** Text from the clone, safe to print in a terminal and to send to a client. */
export function cleanAuditText(text: string, max = MAX_PATH_CHARS): string {
  const clean = redactText(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�");
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

type Looked =
  | { state: "missing" }
  | { state: "error"; code: string }
  | { state: "file" | "directory" | "symlink" | "other"; executable: boolean };

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "error";
}

async function look(path: string): Promise<Looked> {
  try {
    const stats = await lstat(path);
    const executable = (stats.mode & 0o111) !== 0;
    if (stats.isSymbolicLink()) return { state: "symlink", executable };
    if (stats.isDirectory()) return { state: "directory", executable };
    return { state: stats.isFile() ? "file" : "other", executable };
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR"
      ? { state: "missing" }
      : { state: "error", code };
  }
}

/** The bytes of a regular file, without following a symlink or waiting on a pipe. */
async function readSmallFile(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("it is not a regular file");
    }
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_CONFIG_BYTES) {
        throw new Error("it is too large");
      }
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** Settings of `core` that name a program, or replace the hooks. */
const CORE_SETTINGS: Readonly<Record<string, string>> = {
  fsmonitor: "runs a program on almost every command",
  hookspath: "replaces the hooks folder",
  sshcommand: "runs a program to reach a remote",
  pager: "runs a program to show output",
  editor: "runs a program to edit messages",
  gitproxy: "runs a program to reach a remote",
  askpass: "runs a program to ask for a password",
  alternaterefscommand: "runs a program during fetch",
};

const GIT_BOOLEANS = new Set(["", "true", "false", "yes", "no", "on", "off", "1", "0"]);

/** Why a setting is dangerous, or undefined when it is not one this looks for. */
export function dangerousSetting(entry: ConfigEntry): string | undefined {
  const { section, subsection, name } = entry;
  const value = entry.value ?? "";
  const plain = subsection === undefined;
  const shell = value.trimStart().startsWith("!");
  switch (section) {
    case "core":
      return plain && Object.hasOwn(CORE_SETTINGS, name) ? CORE_SETTINGS[name] : undefined;
    case "alias":
      // `[alias] st = !cmd`, and `[alias "st"] command = !cmd`.
      return (plain || name === "command") && shell ? "an alias that runs a shell" : undefined;
    case "filter":
      return plain ? undefined : "a filter that runs on files";
    case "diff":
      if (plain) return name === "external" ? "runs a program to compare files" : undefined;
      return ["textconv", "command", "external"].includes(name)
        ? "runs a program to compare files"
        : undefined;
    case "credential":
      return name === "helper" ? "runs a program that is given passwords" : undefined;
    case "url":
      return !plain && (name === "insteadof" || name === "pushinsteadof")
        ? "sends fetches or pushes to another address"
        : undefined;
    case "remote":
      if (plain) return undefined;
      if (name === "pushurl") return "sends pushes to another address";
      if (name === "receivepack" || name === "uploadpack") return "runs a program for the remote";
      if (name === "vcs" || (name === "url" && /^[a-z0-9+.-]+::/i.test(value))) {
        return "runs a remote helper program";
      }
      return undefined;
    case "merge":
      return !plain && name === "driver" ? "runs a program to merge files" : undefined;
    case "difftool":
    case "mergetool":
      return !plain && (name === "cmd" || name === "path") ? "runs a program" : undefined;
    case "gpg":
      return name === "program" || (subsection === "ssh" && name === "defaultkeycommand")
        ? "runs a program to sign or check commits"
        : undefined;
    case "sequence":
      return plain && name === "editor" ? "runs a program during a rebase" : undefined;
    case "interactive":
      return plain && name === "difffilter" ? "runs a program to show changes" : undefined;
    case "pager":
      return plain && !GIT_BOOLEANS.has(value.toLowerCase())
        ? "runs a program to show output"
        : undefined;
    case "trailer":
      return !plain && (name === "command" || name === "cmd") ? "runs a program" : undefined;
    case "submodule":
      return !plain && name === "update" && shell ? "an update that runs a shell" : undefined;
    case "protocol":
      return name === "allow" && (plain || subsection === "ext") && value !== "never"
        ? "can let a remote address run a program"
        : undefined;
    default:
      return undefined;
  }
}

function isInclude(entry: ConfigEntry): boolean {
  return (
    entry.name === "path" &&
    ((entry.section === "include" && entry.subsection === undefined) ||
      (entry.section === "includeif" && entry.subsection !== undefined))
  );
}

type Inside = { ok: true; path: string } | { ok: false; problem: string };

class CloneScan {
  readonly findings: AuditFinding[] = [];
  private truncated = false;
  private readonly gitDirs = new Set<string>();
  private readonly configs = new Set<string>();
  private includes = 0;

  constructor(private readonly root: string) {}

  add(kind: AuditFindingKind, path: string, detail: string, key?: string): void {
    if (this.findings.length >= MAX_FINDINGS) {
      if (!this.truncated) {
        this.truncated = true;
        this.findings.push({
          kind: "limit",
          path: cleanAuditText(this.root),
          detail: `there are more than ${MAX_FINDINGS} findings; the rest are left out`,
        });
      }
      return;
    }
    this.findings.push({
      kind,
      path: cleanAuditText(path),
      ...(key === undefined ? {} : { key: cleanAuditText(key, MAX_KEY_CHARS) }),
      detail: cleanAuditText(detail),
    });
  }

  unreadable(path: string, reason: string): void {
    this.add("unreadable", path, `could not be checked (${reason})`);
  }

  private contains(path: string): boolean {
    return path === this.root || path.startsWith(this.root + sep);
  }

  /**
   * Follows `target` from `base` one part at a time, as the system would. It
   * fails on a symlink, a missing part, or a step out of the clone.
   */
  private async resolveInside(base: string, target: string): Promise<Inside> {
    const outside: Inside = { ok: false, problem: "points outside the clone" };
    let current = base;
    let rest = target;
    if (target.startsWith("~") || target.startsWith("%(")) {
      return outside;
    }
    if (isAbsolute(target)) {
      if (!target.startsWith(this.root + sep)) return outside;
      current = this.root;
      rest = target.slice(this.root.length + 1);
    }
    const parts = rest.split("/").filter((part) => part !== "" && part !== ".");
    for (const [index, part] of parts.entries()) {
      if (part === "..") {
        current = dirname(current);
        if (!this.contains(current)) return outside;
        continue;
      }
      current = join(current, part);
      const found = await look(current);
      if (found.state === "symlink") return { ok: false, problem: "goes through a symlink" };
      if (found.state === "error") {
        return { ok: false, problem: `cannot be read (${found.code})` };
      }
      if (found.state === "missing" || (index < parts.length - 1 && found.state !== "directory")) {
        return { ok: false, problem: "does not exist" };
      }
    }
    return this.contains(current) ? { ok: true, path: current } : outside;
  }

  /** Everything git reads from one repository directory. */
  async gitDir(dir: string): Promise<void> {
    if (this.gitDirs.has(dir)) return;
    this.gitDirs.add(dir);
    try {
      await readdir(dir);
    } catch (error) {
      this.unreadable(dir, errorCode(error));
      return;
    }
    const commondir = join(dir, "commondir");
    if ((await look(commondir)).state !== "missing") {
      this.add("git_dir", commondir, "makes git read settings and hooks from another folder");
    }
    await this.hooks(join(dir, "hooks"));
    for (const name of ["config", "config.worktree"]) {
      await this.configFile(join(dir, name), dir);
    }
    await this.worktrees(join(dir, "worktrees"));
    await this.modules(join(dir, "modules"));
  }

  private async hooks(dir: string): Promise<void> {
    const entries = await this.list(dir, "hook");
    for (const name of entries) {
      if (name.endsWith(".sample")) continue;
      const path = join(dir, name);
      const found = await look(path);
      const what =
        found.state === "file"
          ? found.executable
            ? "an executable hook"
            : "a hook file that is not a sample"
          : found.state === "symlink"
            ? "a symlink among the hooks"
            : found.state === "directory"
              ? "a folder among the hooks"
              : "an entry among the hooks";
      this.add("hook", path, what);
    }
  }

  /** The names in a folder git would look into. A missing one has none. */
  private async list(dir: string, kind: AuditFindingKind): Promise<string[]> {
    const found = await look(dir);
    if (found.state === "missing") return [];
    if (found.state !== "directory") {
      this.add(kind, dir, "is not a plain folder, so what it holds was not checked");
      return [];
    }
    try {
      return (await readdir(dir)).sort();
    } catch (error) {
      this.unreadable(dir, errorCode(error));
      return [];
    }
  }

  private async worktrees(dir: string): Promise<void> {
    for (const name of await this.list(dir, "git_dir")) {
      const entry = join(dir, name);
      await this.configFile(join(entry, "config.worktree"), entry);
      const commondir = join(entry, "commondir");
      if ((await look(commondir)).state === "missing") continue;
      try {
        if ((await readSmallFile(commondir)).toString("utf8").trim() !== "../..") {
          this.add("git_dir", commondir, "points a worktree at another repository");
        }
      } catch (error) {
        this.unreadable(commondir, errorCode(error));
      }
    }
  }

  /** Submodule repositories, whose names may hold slashes. git runs in them too. */
  private async modules(dir: string): Promise<void> {
    for (const name of await this.list(dir, "git_dir")) {
      const path = join(dir, name);
      const found = await look(path);
      if (found.state === "symlink") {
        this.add("git_dir", path, "is a symlink, so what it holds was not checked");
      } else if (found.state === "error") {
        this.unreadable(path, found.code);
      } else if (found.state === "directory") {
        const isRepository =
          (await look(join(path, "HEAD"))).state !== "missing" ||
          (await look(join(path, "config"))).state !== "missing";
        await (isRepository ? this.gitDir(path) : this.modules(path));
      }
    }
  }

  /**
   * Checks one config file and the files it includes. `chain` holds the files
   * that included this one.
   */
  private async configFile(
    path: string,
    gitDir: string,
    chain: readonly string[] = [],
  ): Promise<void> {
    const found = await look(path);
    if (found.state === "missing") return;
    if (found.state === "error") {
      this.unreadable(path, found.code);
      return;
    }
    if (found.state !== "file") {
      this.add(
        chain.length === 0 ? "config" : "include",
        path,
        found.state === "symlink" ? "is a symlink and was not read" : "is not a regular file",
      );
      return;
    }
    if (this.configs.has(path)) return;
    this.configs.add(path);

    let bytes: Buffer;
    try {
      bytes = await readSmallFile(path);
    } catch (error) {
      this.unreadable(path, (error as Error).message);
      return;
    }
    const { entries, error } = parseGitConfig(bytes);
    if (error !== undefined) {
      this.unreadable(path, error);
    }
    for (const entry of entries) {
      const why = dangerousSetting(entry);
      if (why !== undefined) {
        const value =
          entry.value === undefined ? "" : ` = ${cleanAuditText(entry.value, MAX_VALUE_CHARS)}`;
        this.add("config", path, `${why}${value}`, configKey(entry));
      }
      if (entry.section === "core" && entry.subsection === undefined && entry.name === "worktree") {
        // A submodule names its own folder here. Anywhere else would be staged and pushed.
        if (!(await this.resolveInside(gitDir, entry.value ?? "")).ok) {
          this.add(
            "config",
            path,
            `moves the work tree out of the clone = ${cleanAuditText(entry.value ?? "", MAX_VALUE_CHARS)}`,
            configKey(entry),
          );
        }
      }
      if (isInclude(entry)) {
        await this.include(path, gitDir, entry, [...chain, path]);
      }
    }
  }

  /** Every include is followed, whatever its condition says. */
  private async include(
    from: string,
    gitDir: string,
    entry: ConfigEntry,
    chain: readonly string[],
  ): Promise<void> {
    const target = entry.value ?? "";
    const report = (problem: string): void => {
      this.add(
        "include",
        from,
        `the included file ${cleanAuditText(target, MAX_VALUE_CHARS)} ${problem}`,
        configKey(entry),
      );
    };
    if (target === "") {
      report("is not named");
      return;
    }
    const resolved = await this.resolveInside(dirname(from), target);
    if (!resolved.ok) {
      report(resolved.problem);
      return;
    }
    if (chain.includes(resolved.path)) {
      report("includes itself again");
      return;
    }
    this.includes += 1;
    if (chain.length > MAX_INCLUDE_DEPTH || this.includes > MAX_INCLUDES) {
      report("is one include too many to check");
      return;
    }
    await this.configFile(resolved.path, gitDir, chain);
  }

  /** The `.git` of a nested repository or submodule. */
  private async nestedGit(folder: string): Promise<void> {
    const path = join(folder, ".git");
    const found = await look(path);
    if (found.state === "directory") {
      await this.gitDir(path);
      return;
    }
    if (found.state !== "file") {
      this.add("git_dir", path, "is neither a folder nor a gitfile");
      return;
    }
    let text: string;
    try {
      text = (await readSmallFile(path)).toString("utf8");
    } catch (error) {
      this.unreadable(path, errorCode(error));
      return;
    }
    // A submodule's gitfile points into .git/modules, which is checked.
    const target = /^gitdir: (.+?)[\r\n]*$/.exec(text)?.[1];
    const resolved = target === undefined ? undefined : await this.resolveInside(folder, target);
    const modules = join(this.root, ".git", "modules") + sep;
    if (resolved?.ok !== true || !resolved.path.startsWith(modules)) {
      this.add("git_dir", path, "is a gitfile that does not point into .git/modules");
    }
  }

  /**
   * Looks through the work tree for other repositories. git runs in a
   * submodule, and the owner may `cd` into any folder, so each gets the same
   * checks. A bare repository needs no `.git` to be found by git.
   */
  async workTree(maxEntries: number): Promise<void> {
    const pending = [this.root];
    let seen = 0;
    while (pending.length > 0) {
      const folder = pending.pop()!;
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch (error) {
        this.unreadable(folder, errorCode(error));
        continue;
      }
      seen += entries.length;
      if (seen > maxEntries) {
        this.add("limit", this.root, `holds more than ${maxEntries} files; not all were searched`);
        return;
      }
      const names = new Set(entries.map((entry) => entry.name));
      if (
        names.has("HEAD") &&
        (names.has("commondir") || (names.has("objects") && names.has("refs")))
      ) {
        await this.gitDir(folder);
      }
      for (const entry of entries) {
        if (entry.name === ".git") {
          if (folder !== this.root) await this.nestedGit(folder);
        } else if (entry.isDirectory()) {
          pending.push(join(folder, entry.name));
        }
      }
    }
  }

  /** The clone's own `.git`, which must be a plain folder. */
  async topGit(): Promise<void> {
    const path = join(this.root, ".git");
    const found = await look(path);
    if (found.state === "directory") {
      await this.gitDir(path);
    } else if (found.state === "missing") {
      this.add("git_dir", path, "there is no .git folder here");
    } else if (found.state === "error") {
      this.unreadable(path, found.code);
    } else if (found.state === "symlink") {
      this.add("git_dir", path, ".git is a symlink");
    } else {
      let detail = ".git is a file, not a folder";
      try {
        const text = (await readSmallFile(path)).toString("utf8");
        const target = /^gitdir: (.+?)[\r\n]*$/.exec(text)?.[1];
        if (target !== undefined) {
          detail = `.git is a gitfile (gitdir: ${cleanAuditText(target, MAX_VALUE_CHARS)})`;
        }
      } catch (error) {
        detail = `${detail} and could not be read (${errorCode(error)})`;
      }
      this.add("git_dir", path, detail);
    }
  }
}

/**
 * Scans the clone in `dir`. An empty `findings` means nothing was found; any
 * finding, an unreadable file included, means the owner should look first.
 */
export async function auditClone(
  dir: string,
  options: AuditCloneOptions = {},
): Promise<CloneAudit> {
  const root = resolve(dir);
  const scan = new CloneScan(root);
  const found = await look(root);
  if (found.state !== "directory") {
    if (found.state === "error") {
      scan.unreadable(root, found.code);
    } else {
      scan.add(
        "git_dir",
        root,
        found.state === "missing" ? "does not exist" : "is not a plain folder",
      );
    }
    return { findings: scan.findings };
  }
  await scan.topGit();
  await scan.workTree(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  return { findings: scan.findings };
}
