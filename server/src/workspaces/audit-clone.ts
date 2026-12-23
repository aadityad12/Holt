/**
 * A read-only scan of one clone for git traps. The `agent` user can write
 * inside `.git/`, and git runs programs from hooks and from some settings when
 * the owner works there. See docs/operations.md, "Workspaces".
 *
 * git is never run: the files are read directly, so nothing in the clone is
 * evaluated. agent can change the clone while it is read, so every name is
 * looked up one part at a time in a folder that is already held open, and no
 * symlink is followed at any step. Only the settings a fresh clone has are
 * accepted, with values that keep it to `origin` on github.com; every other one
 * is a finding. A finding says which kind of setting it is but quotes neither
 * its value nor any name the clone chose, either of which may be a secret. What
 * cannot be checked is a finding, so an empty list means everything was read and
 * nothing was found. The result is about the clone as it was when it was read.
 */
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import type { AuditFinding, AuditFindingKind } from "@holt/shared";
import { redactText } from "../redact.js";
import { decodeUtf8, parseGitConfig, type ConfigEntry } from "./git-config.js";
import { isBranchRef, isOriginFetchRefspec } from "./refname.js";
import { cloneFolderName, isWorkspaceRepo } from "./repo.js";

/** git itself follows 10. Anything deeper than this is reported instead. */
export const MAX_INCLUDE_DEPTH = 8;
/** How many includes are followed in one clone, a file included twice counting twice. */
export const MAX_INCLUDES = 64;
const MAX_INCLUDE_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_FINDINGS = 200;
const DEFAULT_MAX_ENTRIES = 1_000_000;
/** One folder is held open at each level, so the levels are bounded. */
export const MAX_FOLDER_DEPTH = 100;

const MAX_PATH_CHARS = 1000;
const MAX_KEY_CHARS = 200;
const TOO_DEEP = "is too many folders deep to be followed";
/** Where git keeps the to-do list of an unfinished rebase, am or cherry-pick. */
const INTERRUPTED = ["rebase-merge", "rebase-apply", "sequencer"];

export interface AuditCloneOptions {
  /** The most files and folders looked at while searching for nested repositories. */
  maxEntries?: number;
  /**
   * The `owner/repo` that `origin` must name. Without it, the folder's name says
   * so when it is `<owner>__<repo>`.
   */
  expectedRepo?: string;
  /**
   * The folder of a project with no repository. It need not be a clone or have
   * an `origin`; everything else is checked as in one.
   */
  plain?: boolean;
  /**
   * The path to open the clone by, such as a name in a folder the caller holds
   * open. Findings still name `dir`.
   */
  openAt?: string;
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
  | { state: "file" | "directory" | "symlink" | "other"; executable: boolean; id: string };

/** The error's code, or its message for one of this module's own. */
function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? (error as Error).message ?? "error";
}

/** What is at `path`, which is not followed when it is a symlink. */
async function look(path: string): Promise<Looked> {
  try {
    const stats = await lstat(path, { bigint: true });
    const found = {
      executable: (stats.mode & 0o111n) !== 0n,
      id: `${stats.dev}:${stats.ino}`,
    };
    if (stats.isSymbolicLink()) return { state: "symlink", ...found };
    if (stats.isDirectory()) return { state: "directory", ...found };
    return { state: stats.isFile() ? "file" : "other", ...found };
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR"
      ? { state: "missing" }
      : { state: "error", code };
  }
}

/**
 * A folder held open. Names are looked up in it through `/proc/self/fd`, one
 * part at a time, so a folder swapped for a symlink above leads nowhere.
 */
class Folder {
  private constructor(
    private readonly handle: FileHandle,
    /** Where it was found, for findings only. */
    readonly path: string,
    /** Device and inode. */
    readonly id: string,
  ) {}

  /** Fails for anything but a real folder, a symlink to one included. */
  static async open(at: string, path: string): Promise<Folder> {
    const handle = await open(
      at,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      const stats = await handle.stat({ bigint: true });
      return new Folder(handle, path, `${stats.dev}:${stats.ino}`);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private get proc(): string {
    return `/proc/self/fd/${this.handle.fd}`;
  }

  /** The path of one name in this folder. A name with more than one part is refused. */
  private at(name: string): string {
    if (name === "" || name === "." || name === ".." || /[/\0]/.test(name)) {
      throw new Error("it is not the name of one file");
    }
    return `${this.proc}/${name}`;
  }

  look(name: string): Promise<Looked> {
    return look(this.at(name));
  }

  async has(name: string): Promise<boolean> {
    return (await this.look(name)).state !== "missing";
  }

  entries(): Promise<Dirent[]> {
    return readdir(this.proc, { withFileTypes: true });
  }

  async names(): Promise<string[]> {
    return (await readdir(this.proc)).sort();
  }

  child(name: string): Promise<Folder> {
    return Folder.open(this.at(name), join(this.path, name));
  }

  /** The bytes of a regular file, without following a symlink or waiting on a pipe. */
  async read(name: string): Promise<{ bytes: Buffer; id: string }> {
    const handle = await open(
      this.at(name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stats = await handle.stat({ bigint: true });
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
      return { bytes: buffer.subarray(0, length), id: `${stats.dev}:${stats.ino}` };
    } finally {
      await handle.close();
    }
  }

  /** The text of a file; it throws rather than name a file git would not open. */
  async readText(name: string): Promise<string> {
    return decodeUtf8((await this.read(name)).bytes);
  }

  close(): Promise<void> {
    return this.handle.close();
  }
}

/** The folders from the clone down to one of them, each held open. */
type Chain = readonly Folder[];

const last = (chain: Chain): Folder => chain[chain.length - 1]!;

/**
 * The settings `git clone --filter=blob:none`, `git remote add` and tracking a
 * branch write. Everything else is a finding: git has too many settings that run
 * a program or redirect it to list the dangerous ones.
 */
const ALLOWED_PLAIN: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set([
    "repositoryformatversion",
    "filemode",
    "bare",
    "logallrefupdates",
    "ignorecase",
    "precomposeunicode",
  ]),
  extensions: new Set(["partialclone", "worktreeconfig", "objectformat", "refstorage"]),
};

/** The same, for `[section "name"]`. */
const ALLOWED_NAMED: Readonly<Record<string, ReadonlySet<string>>> = {
  remote: new Set(["url", "fetch", "promisor", "partialclonefilter"]),
  branch: new Set(["remote", "merge"]),
};

function isAllowed({ section, subsection, name }: ConfigEntry): boolean {
  const table = subsection === undefined ? ALLOWED_PLAIN : ALLOWED_NAMED;
  return Object.hasOwn(table, section) && table[section]!.has(name);
}

/** `transport::address`, which makes git run `git-remote-<transport>`. */
const REMOTE_HELPER = /^[a-z0-9+.-]+::/i;

/** The remote a clone is made with. git pushes wherever another one says. */
const REMOTE = "origin";
/**
 * The one other remote a clone may have: the owner's fork, which Publish adds.
 * It must be a github.com repository with the project's name.
 */
const FORK_REMOTE = "fork";
const FORK_REFSPEC = `+refs/heads/*:refs/remotes/${FORK_REMOTE}/*`;

/** No user name, port, other host or other scheme fits. */
const GITHUB_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/;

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

/** What a well known trap does, to say more than that it is not allowed. */
function knownTrap(entry: ConfigEntry): string | undefined {
  const { section, subsection, name } = entry;
  const value = entry.value ?? "";
  const plain = subsection === undefined;
  const shell = value.trimStart().startsWith("!");
  switch (section) {
    case "core":
      return plain && Object.hasOwn(CORE_SETTINGS, name) ? CORE_SETTINGS[name] : undefined;
    case "alias":
      // An alias with no "!" can still start with `-c`, which sets anything.
      return shell ? "an alias that runs a shell" : "an alias, which can change git settings";
    case "http":
      return "changes how git connects: the proxy, the certificates or the address";
    case "lfs":
      return "configures Git LFS, which can run programs";
    case "hook":
      return "runs a program as a hook";
    case "filter":
      return "a filter that runs on files";
    case "diff":
      return ["textconv", "command", "external"].includes(name)
        ? "runs a program to compare files"
        : undefined;
    case "credential":
      return name === "helper"
        ? "runs a program that is given passwords"
        : "changes how passwords are looked up";
    case "url":
      return "sends fetches or pushes to another address";
    case "remote":
      if (name === "pushurl") return "sends pushes to another address";
      if (name === "proxy") return "sends the connection through a proxy";
      if (name === "receivepack" || name === "uploadpack") return "runs a program for the remote";
      return name === "vcs" ? "runs a remote helper program" : undefined;
    case "merge":
      return !plain && name === "driver" ? "runs a program to merge files" : undefined;
    case "difftool":
    case "mergetool":
      return name === "cmd" || name === "path" ? "runs a program" : undefined;
    case "gpg":
      return name === "program" || name === "defaultkeycommand"
        ? "runs a program to sign or check commits"
        : undefined;
    case "sequence":
      return name === "editor" ? "runs a program during a rebase" : undefined;
    case "interactive":
      return name === "difffilter" ? "runs a program to show changes" : undefined;
    case "pager":
      return "can run a program to show output";
    case "trailer":
      return name === "command" || name === "cmd" ? "runs a program" : undefined;
    case "submodule":
      return name === "update" && shell ? "an update that runs a shell" : undefined;
    case "protocol":
      return name === "allow" ? "can let a remote address run a program" : undefined;
    default:
      return undefined;
  }
}

/** Whether a project is the one a clone is for. Names are compared without case. */
interface Expected {
  /** True for the project itself, which `origin` must name. */
  project: (repo: string) => boolean;
  /** True for a repository that can be a fork of it: the same name. */
  fork: (repo: string) => boolean;
}

function expectedProject(root: string, expectedRepo: string | undefined): Expected {
  const nameOf = (repo: string): string => repo.slice(repo.indexOf("/") + 1).toLowerCase();
  if (expectedRepo !== undefined) {
    return {
      project: (repo) => repo.toLowerCase() === expectedRepo.toLowerCase(),
      fork: (repo) => nameOf(repo) === nameOf(expectedRepo),
    };
  }
  const folder = basename(root).toLowerCase();
  // A folder not named `<owner>__<repo>` says nothing about the project.
  const known = folder.includes("__");
  return {
    project: (repo) => !known || cloneFolderName(repo).toLowerCase() === folder,
    // The part after the owner and "__" is the project's name, so an owner or
    // project that holds "__" itself cannot make another name pass.
    fork: (repo) => !known || folder.slice(folder.indexOf("__") + 2) === nameOf(repo),
  };
}

/** What the config files of one repository share. */
interface Repository {
  /** The way to the repository directory. */
  chain: Chain;
  /** Set for the clone's own repository, whose `origin` must be its project. */
  expected: Expected | undefined;
  /** The remotes that have an address already. */
  addressed: Set<string>;
  /**
   * How many addresses of `origin` are in config git always reads here: the main
   * file and what it includes without a condition, and `config.worktree` when it
   * is switched on. Only these say which project a clone is.
   */
  effectiveOrigins: number;
  /** Set when the main config file switches `config.worktree` on. */
  worktreeConfig: boolean;
  /** Set when a part of the config could not be read. */
  incomplete: boolean;
}

/** Why an `origin` address cannot be trusted. */
function badAddress(value: string, expected: Expected | undefined): string | undefined {
  const [, owner, name] = GITHUB_URL.exec(value) ?? [];
  const repo = `${owner}/${name}`;
  if (owner === undefined || !isWorkspaceRepo(repo)) {
    return "is not a plain https://github.com/<owner>/<repo> address";
  }
  return expected === undefined || expected.project(repo)
    ? undefined
    : "names another project than the one this clone is for";
}

/**
 * Why a setting is a finding, or undefined when it is one a clone may have. The
 * reason never holds the value.
 */
function distrusted(
  entry: ConfigEntry,
  repository: Repository,
  /** The fork has an address somewhere in this file, before or after the entry. */
  forkInFile = false,
): string | undefined {
  const { section, subsection, name } = entry;
  const value = entry.value ?? "";
  // A submodule has no fork of its own: there, only origin belongs.
  const fork = repository.expected !== undefined;
  const otherRemote =
    section === "remote" &&
    subsection !== undefined &&
    subsection !== REMOTE &&
    !(fork && subsection === FORK_REMOTE);
  // git sends a push to every address of a remote, wherever they are written.
  let second = false;
  if (section === "remote" && subsection !== undefined && name === "url") {
    second = repository.addressed.has(subsection);
    repository.addressed.add(subsection);
  }
  if (!isAllowed(entry)) {
    return knownTrap(entry) ?? "disallowed git config key";
  }
  // These values name where git connects.
  const connects =
    (section === "remote" && name === "url") ||
    (section === "branch" && name === "remote") ||
    (section === "extensions" && name === "partialclone");
  if (connects && REMOTE_HELPER.test(value)) {
    return "runs a remote helper program";
  }
  if (second) {
    return "is a second address for the remote, and git pushes to every one";
  }
  if (otherRemote) {
    return "belongs to a remote other than origin, which could take a push";
  }
  if (section === "remote" && subsection === FORK_REMOTE) {
    if (name === "url") {
      const [, owner, project] = GITHUB_URL.exec(value) ?? [];
      // A plain owner and name, as origin's: no "..", no leading "-", no query.
      return owner !== undefined &&
        isWorkspaceRepo(`${owner}/${project}`) &&
        repository.expected!.fork(`${owner}/${project}`)
        ? undefined
        : "is not a github.com fork of the project";
    }
    if (name === "fetch") {
      return value === FORK_REFSPEC
        ? undefined
        : "does not keep what is fetched under refs/remotes/fork/";
    }
    // The fork is never a partial clone's source: only origin may be.
    return "is not something the fork remote needs";
  }
  if (section === "remote" && name === "url") {
    return badAddress(value, repository.expected);
  }
  // A branch may follow the fork, once the fork has its address.
  if (
    section === "branch" &&
    name === "remote" &&
    value === FORK_REMOTE &&
    repository.expected !== undefined &&
    (forkInFile || repository.addressed.has(FORK_REMOTE))
  ) {
    return undefined;
  }
  if (section === "remote" && name === "fetch") {
    return isOriginFetchRefspec(value)
      ? undefined
      : "does not keep what is fetched under refs/remotes/origin/";
  }
  if (section === "branch" && name === "merge") {
    return isBranchRef(value) ? undefined : "does not name a branch under refs/heads/";
  }
  if (isWorktreeConfig(entry) && parseGitBool(entry.value) === undefined) {
    return "is not a valid boolean";
  }
  // A name git does not know is taken for an address or a path.
  return connects && value !== REMOTE ? "does not name the remote origin" : undefined;
}

/** Sections whose middle part is an address or a condition, never shown. */
const ADDRESS_SECTIONS: ReadonlySet<string> = new Set(["credential", "http", "includeif", "url"]);

/**
 * The settings whose section and name are spelled out in a finding: the ones a
 * clone has, and the ones known to be traps. Any other name is the clone's own
 * text, which may be a secret.
 */
const SHOWN_NAMES: Readonly<Record<string, string>> = {
  alias: "command",
  branch: "remote merge pushremote rebase",
  core:
    "repositoryformatversion filemode bare logallrefupdates ignorecase precomposeunicode " +
    "worktree " +
    Object.keys(CORE_SETTINGS).join(" "),
  credential: "helper username usehttppath",
  diff: "textconv command external",
  difftool: "cmd path",
  extensions: "partialclone worktreeconfig objectformat refstorage",
  filter: "clean smudge process required",
  gpg: "program defaultkeycommand",
  hook: "command event",
  http:
    "proxy proxyauthmethod sslverify sslcainfo sslcapath sslcert sslkey extraheader " +
    "cookiefile savecookies curloptresolve followredirects",
  include: "path",
  includeif: "path",
  interactive: "difffilter",
  lfs: "url pushurl path args standalonetransferagent",
  merge: "driver",
  mergetool: "cmd path",
  protocol: "allow",
  remote: "url fetch promisor partialclonefilter pushurl push proxy receivepack uploadpack vcs",
  sequence: "editor",
  submodule: "url update active",
  trailer: "command cmd",
  url: "insteadof pushinsteadof",
};

/** Sections where, with no middle part, the name itself is chosen by the clone. */
const OWN_NAMES: ReadonlySet<string> = new Set(["alias", "pager"]);

const UNRECOGNIZED = "unrecognized config setting";

/**
 * The shape of a key, or undefined when it is not one to spell out. Its middle
 * part is the clone's own text, which may hold an address with a password or a
 * token in it, so only `origin` is spelled out.
 */
function shownKey({ section, subsection, name }: ConfigEntry): string | undefined {
  if (subsection === undefined && OWN_NAMES.has(section)) return `${section}.<name>`;
  if (!Object.hasOwn(SHOWN_NAMES, section) || !SHOWN_NAMES[section]!.split(" ").includes(name)) {
    return undefined;
  }
  if (subsection === undefined) return `${section}.${name}`;
  const middle =
    section === "remote" && (subsection === REMOTE || subsection === FORK_REMOTE)
      ? subsection
      : ADDRESS_SECTIONS.has(section)
        ? "<redacted>"
        : "<name>";
  return `${section}.${middle}.${name}`;
}

function isInclude(entry: ConfigEntry): boolean {
  return (
    entry.name === "path" &&
    ((entry.section === "include" && entry.subsection === undefined) ||
      (entry.section === "includeif" && entry.subsection !== undefined))
  );
}

const isOriginAddress = ({ section, subsection, name }: ConfigEntry): boolean =>
  section === "remote" && subsection === REMOTE && name === "url";

const isWorktreeConfig = ({ section, subsection, name }: ConfigEntry): boolean =>
  section === "extensions" && subsection === undefined && name === "worktreeconfig";

const INT32_MIN = -(1n << 31n);
const INT32_MAX = (1n << 31n) - 1n;
const GIT_INT = /^[\t\n\v\f\r ]*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)([kKmMgG]?)$/;
const GIT_INT_SCALE: Readonly<Record<string, bigint>> = {
  "": 1n,
  k: 1024n,
  m: 1024n * 1024n,
  g: 1024n * 1024n * 1024n,
};

/** Parses a boolean as git's `git_parse_maybe_bool` (parse.c) does, or undefined if invalid. */
function parseGitBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return true;
  const lower = value.toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off" || lower === "") return false;
  const match = GIT_INT.exec(value);
  if (match === null) return undefined;
  const [, sign, digits, suffix] = match;
  let number: bigint;
  if (digits!.startsWith("0x") || digits!.startsWith("0X")) {
    number = BigInt(digits!);
  } else if (digits!.length > 1 && digits!.startsWith("0")) {
    number = BigInt(`0o${digits!.slice(1)}`);
  } else {
    number = BigInt(digits!);
  }
  number *= GIT_INT_SCALE[suffix!.toLowerCase()]!;
  if (sign === "-") number = -number;
  if (number < INT32_MIN || number > INT32_MAX) return undefined;
  return number !== 0n;
}

/** Where a path in a setting leads: the last folder held, and the name in it. */
interface End {
  chain: Chain;
  /** undefined when the path ends at the last folder itself. */
  name: string | undefined;
  path: string;
}

class CloneScan {
  readonly findings: AuditFinding[] = [];
  private truncated = false;
  /** Repository directories and module folders checked already, by inode. */
  private readonly gitDirs = new Set<string>();
  private readonly moduleDirs = new Set<string>();
  private moduleEntries = 0;
  private includes = 0;
  private includeBytes = 0;
  private seen = 0;
  private tooMany = false;
  /**
   * Set while reading what a nested `.git` file points to. Findings name that
   * file: where it points is text of the clone's.
   */
  private reportAs: string | undefined;

  constructor(
    private readonly root: string,
    private readonly maxEntries: number,
    private readonly expected: Expected,
  ) {}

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
      path: cleanAuditText(this.reportAs ?? path),
      ...(key === undefined ? {} : { key: cleanAuditText(key, MAX_KEY_CHARS) }),
      detail: cleanAuditText(detail),
    });
  }

  unreadable(path: string, reason: string): void {
    this.add("unreadable", path, `could not be checked (${reason})`);
  }

  /**
   * Runs `use` on a folder of an open one. One that cannot be opened, such as a
   * folder swapped for a symlink since it was seen, is a finding.
   */
  private async enter(
    parent: Folder,
    name: string,
    use: (folder: Folder) => Promise<void>,
  ): Promise<void> {
    let folder: Folder;
    try {
      folder = await parent.child(name);
    } catch (error) {
      this.unreadable(join(parent.path, name), errorCode(error));
      return;
    }
    try {
      await use(folder);
    } finally {
      await folder.close();
    }
  }

  private async namesOf(folder: Folder): Promise<string[] | undefined> {
    try {
      return await folder.names();
    } catch (error) {
      this.unreadable(folder.path, errorCode(error));
      return undefined;
    }
  }

  /** Runs `use` on a folder git would look into, when it is there. */
  private async lookInto(
    parent: Folder,
    name: string,
    kind: AuditFindingKind,
    use: (folder: Folder, names: string[]) => Promise<void>,
  ): Promise<void> {
    const found = await parent.look(name);
    if (found.state === "missing") return;
    if (found.state !== "directory") {
      this.add(
        kind,
        join(parent.path, name),
        "is not a plain folder, so what it holds was not checked",
      );
      return;
    }
    await this.enter(parent, name, async (folder) => {
      const names = await this.namesOf(folder);
      if (names !== undefined) await use(folder, names);
    });
  }

  /** Everything git reads from one repository directory, the last of `chain`. */
  async gitDir(chain: Chain, main = false): Promise<void> {
    const dir = last(chain);
    if (this.gitDirs.has(dir.id)) return;
    this.gitDirs.add(dir.id);
    if ((await this.namesOf(dir)) === undefined) return;
    if (await dir.has("commondir")) {
      this.add(
        "git_dir",
        join(dir.path, "commondir"),
        "makes git read settings and hooks from another folder",
      );
    }
    await this.objects(dir);
    await this.hooks(dir);
    await this.interrupted(dir);
    const repository: Repository = {
      chain,
      expected: main ? this.expected : undefined,
      addressed: new Set(),
      effectiveOrigins: 0,
      worktreeConfig: false,
      incomplete: false,
    };
    await this.configFile(chain, "config", repository, true);
    await this.configFile(chain, "config.worktree", repository, repository.worktreeConfig);
    // The clone's own origin must be there to say which project it is. A second
    // address is a finding of its own, so there is exactly one when neither is.
    if (main && !repository.incomplete && repository.effectiveOrigins === 0) {
      this.add(
        "config",
        join(dir.path, "config"),
        "is missing, so the clone does not say which project it is",
        "remote.origin.url",
      );
    }
    // The old places for remotes, which git still reads.
    for (const folder of ["remotes", "branches"]) {
      await this.lookInto(dir, folder, "git_dir", async (found, names) => {
        for (const name of names) {
          this.add("git_dir", join(found.path, name), "defines a remote outside the config");
        }
      });
    }
    await this.worktrees(chain, repository);
    // Module folder names are chosen by the clone (for example via a submodule
    // gitfile target), so report findings under .git/modules without echoing them.
    await this.lookInto(dir, "modules", "git_dir", async (modules, names) => {
      const previous = this.reportAs;
      if (this.reportAs === undefined) {
        this.reportAs = modules.path;
      }
      try {
        await this.modules([...chain, modules], names);
      } finally {
        this.reportAs = previous;
      }
    });
  }

  /** A to-do list of `agent`'s runs its `exec` lines when you carry on. */
  private async interrupted(dir: Folder): Promise<void> {
    for (const name of INTERRUPTED) {
      if (await dir.has(name)) {
        this.add(
          "git_dir",
          join(dir.path, name),
          "an interrupted rebase or cherry-pick whose to-do list can run commands",
        );
      }
    }
  }

  /** git must find its objects here: no symlink, and no list of other places. */
  private async objects(dir: Folder): Promise<void> {
    const found = await dir.look("objects");
    if (found.state === "missing") return;
    if (!this.plainFolder(join(dir.path, "objects"), found)) return;
    await this.enter(dir, "objects", async (objects) => {
      const info = await objects.look("info");
      if (info.state === "missing") return;
      if (!this.plainFolder(join(objects.path, "info"), info)) return;
      await this.enter(objects, "info", async (folder) => {
        for (const name of ["alternates", "http-alternates"]) {
          if (await folder.has(name)) {
            this.add(
              "git_dir",
              join(folder.path, name),
              "makes git read objects from another repository",
            );
          }
        }
      });
    });
  }

  private async hooks(dir: Folder): Promise<void> {
    await this.lookInto(dir, "hooks", "hook", async (hooks, names) => {
      for (const name of names) {
        if (name.endsWith(".sample")) continue;
        const found = await hooks.look(name);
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
        this.add("hook", join(hooks.path, name), what);
      }
    });
  }

  /** True for a plain folder. Anything else that git might follow is a finding. */
  private plainFolder(path: string, found: Looked): boolean {
    if (found.state === "directory") return true;
    if (found.state === "error") {
      this.unreadable(path, found.code);
    } else if (found.state === "missing") {
      // A listed name that cannot be found, such as one that is not UTF-8.
      this.unreadable(path, "ENOENT");
    } else {
      this.add(
        "git_dir",
        path,
        found.state === "symlink"
          ? "is a symlink, so what it holds was not checked"
          : "is not a plain folder, so what it holds was not checked",
      );
    }
    return false;
  }

  private async worktrees(chain: Chain, repository: Repository): Promise<void> {
    await this.lookInto(last(chain), "worktrees", "git_dir", async (worktrees, names) => {
      for (const name of names) {
        if (!this.plainFolder(join(worktrees.path, name), await worktrees.look(name))) continue;
        await this.enter(worktrees, name, async (entry) => {
          const entryChain = [...chain, worktrees, entry];
          await this.objects(entry);
          await this.interrupted(entry);
          // Read by git after the repository's own config, so an address adds to its.
          await this.configFile(
            entryChain,
            "config.worktree",
            { ...repository, chain: entryChain, addressed: new Set(repository.addressed) },
            false,
          );
          if (!(await entry.has("commondir"))) return;
          const commondir = join(entry.path, "commondir");
          try {
            if ((await entry.readText("commondir")).trim() !== "../..") {
              this.add("git_dir", commondir, "points a worktree at another repository");
            }
          } catch (error) {
            this.unreadable(commondir, errorCode(error));
          }
        });
      }
    });
  }

  /**
   * Submodule repositories, whose names may hold slashes. git runs in them too.
   * Every folder is searched, also below one that looks like a repository, so a
   * decoy cannot hide the repository under it.
   *
   * `inRefs` is set below the `refs` and `logs` of a repository, where files
   * named `HEAD` or `config` are branches. There, only a folder git itself would
   * take for a repository is one.
   */
  private async modules(chain: Chain, names: string[], inRefs = false): Promise<void> {
    const dir = last(chain);
    if (this.moduleDirs.has(dir.id)) return;
    this.moduleDirs.add(dir.id);
    this.moduleEntries += names.length;
    if (this.moduleEntries > this.maxEntries) {
      this.add(
        "limit",
        dir.path,
        `holds more than ${this.maxEntries} files; not all were searched`,
      );
      return;
    }
    const repository = names.includes("HEAD") && names.includes("objects");
    for (const name of names) {
      const found = await dir.look(name);
      // A file here is not followed by git; a symlink might be.
      if (found.state === "file") continue;
      if (!this.plainFolder(join(dir.path, name), found)) continue;
      if (chain.length >= MAX_FOLDER_DEPTH) {
        this.add("limit", join(dir.path, name), "is too many folders deep to be searched");
        continue;
      }
      await this.enter(dir, name, async (child) => {
        const childChain = [...chain, child];
        const head = await child.has("HEAD");
        const isRepository = inRefs
          ? head && ((await child.has("objects")) || (await child.has("commondir")))
          : head || (await child.has("config"));
        if (isRepository) await this.gitDir(childChain);
        const below = await this.namesOf(child);
        if (below !== undefined) {
          await this.modules(
            childChain,
            below,
            inRefs || (repository && (name === "refs" || name === "logs")),
          );
        }
      });
    }
  }

  /**
   * Checks the config file `name` in the last folder of `chain`, and the files it
   * includes. `effective` says git always reads it here. `active` holds the files
   * being read now, which include this one.
   */
  private async configFile(
    chain: Chain,
    name: string,
    repository: Repository,
    effective: boolean,
    depth = 0,
    active = new Set<string>(),
  ): Promise<void> {
    const dir = last(chain);
    const path = join(dir.path, name);
    const found = await dir.look(name);
    // An included file was there when its path was followed.
    if (found.state === "missing" && depth === 0) return;
    if (found.state !== "file") {
      repository.incomplete = true;
      if (found.state === "error" || found.state === "missing") {
        this.unreadable(path, found.state === "error" ? found.code : "ENOENT");
      } else {
        this.add(
          depth === 0 ? "config" : "include",
          path,
          found.state === "symlink" ? "is a symlink and was not read" : "is not a regular file",
        );
      }
      return;
    }

    let file: { bytes: Buffer; id: string };
    try {
      file = await dir.read(name);
    } catch (error) {
      repository.incomplete = true;
      this.unreadable(path, errorCode(error));
      return;
    }
    if (active.has(file.id)) {
      this.add("include", path, "includes itself again");
      return;
    }
    if (depth > 0) {
      this.includeBytes += file.bytes.length;
      if (this.includeBytes > MAX_INCLUDE_BYTES) {
        repository.incomplete = true;
        this.add("limit", path, "is more included text than can be checked");
        return;
      }
    }
    const { entries, error } = parseGitConfig(file.bytes);
    if (error !== undefined) {
      repository.incomplete = true;
      this.unreadable(path, error);
    }
    active.add(file.id);
    // `git branch --set-upstream-to` edits a branch's section where it is, which
    // can be above the fork's, so the order of sections is not the order of use.
    const forkInFile = entries.some(
      (entry) =>
        entry.section === "remote" && entry.subsection === FORK_REMOTE && entry.name === "url",
    );
    try {
      for (const entry of entries) {
        // An include is judged by where it points and by what it brings in.
        if (isInclude(entry)) {
          // Whether a condition holds depends on where git is run from.
          const always = effective && entry.section === "include";
          await this.include(chain, path, repository, entry, always, depth, active);
          continue;
        }
        if (effective && isOriginAddress(entry)) {
          repository.effectiveOrigins += 1;
        }
        // git reads extensions from the main config file alone.
        if (name === "config" && depth === 0 && isWorktreeConfig(entry)) {
          const parsed = parseGitBool(entry.value);
          if (parsed !== undefined) {
            repository.worktreeConfig = parsed;
          } else {
            repository.worktreeConfig = false;
            repository.incomplete = true;
          }
        }
        let why = distrusted(entry, repository, forkInFile);
        if (
          entry.section === "core" &&
          entry.subsection === undefined &&
          entry.name === "worktree" &&
          (await this.follow(repository.chain, entry.value ?? "", false, async () => {})) !==
            undefined
        ) {
          // What is out there would be staged and pushed.
          why = "moves the work tree out of the clone";
        }
        if (why !== undefined) {
          const key = shownKey(entry);
          this.add("config", path, key === undefined ? UNRECOGNIZED : why, key);
        }
      }
    } finally {
      active.delete(file.id);
    }
  }

  /**
   * Every include is followed, whatever its condition says, and each time it is
   * written: git reads a file again where it is included again.
   */
  private async include(
    chain: Chain,
    from: string,
    repository: Repository,
    entry: ConfigEntry,
    effective: boolean,
    depth: number,
    active: Set<string>,
  ): Promise<void> {
    const target = entry.value ?? "";
    const report = (problem: string): void => {
      repository.incomplete = true;
      this.add("include", from, `the included file ${problem}`, shownKey(entry));
    };
    if (target === "") {
      report("is not named");
      return;
    }
    if (entry.respaced === true) {
      report("is named with spacing that git versions read differently");
      return;
    }
    // Counted before the way is followed: a missing or circular target costs too.
    if (depth >= MAX_INCLUDE_DEPTH || this.includes >= MAX_INCLUDES) {
      report("is one include too many to check");
      return;
    }
    this.includes += 1;
    const problem = await this.follow(chain, target, true, async (end) => {
      if (end.name === undefined) {
        repository.incomplete = true;
        this.add("include", end.path, "is not a regular file");
        return;
      }
      const found = await last(end.chain).look(end.name);
      if ("id" in found && active.has(found.id)) {
        report("includes itself again");
        return;
      }
      await this.configFile(end.chain, end.name, repository, effective, depth + 1, active);
    });
    if (problem !== undefined) report(problem);
  }

  /**
   * Follows `target` from the last folder of `from` one part at a time, as the
   * system would, and runs `use` where it ends. Returns why it could not: a
   * symlink, a missing part, or a step out of the clone. With `withinGit`, also a
   * path that leaves `.git`: what is in the work tree can be swapped by a
   * checkout after the scan.
   */
  private async follow(
    from: Chain,
    target: string,
    withinGit: boolean,
    use: (end: End) => Promise<void>,
  ): Promise<string | undefined> {
    const outside = "points outside the clone";
    if (target.startsWith("~") || target.startsWith("%(")) return outside;
    const chain = [...from];
    let rest = target;
    if (isAbsolute(target)) {
      if (!target.startsWith(this.root + sep)) return outside;
      chain.length = 1;
      rest = target.slice(this.root.length + 1);
    }
    const git = join(this.root, ".git");
    const held = (path: string): boolean =>
      !withinGit || path === git || path.startsWith(git + sep);
    const left = "points outside .git";
    const parts = rest.split("/").filter((part) => part !== "" && part !== ".");
    if (parts.length > MAX_FOLDER_DEPTH) return TOO_DEEP;
    const opened: Folder[] = [];
    try {
      let name: string | undefined;
      for (const [index, part] of parts.entries()) {
        if (part === "..") {
          // The clone itself is the first folder; nothing is above it.
          if (chain.length === 1) return outside;
          const popped = chain.pop();
          // Closed at once, so that `a/../a/..` cannot hold many open.
          if (popped !== undefined && popped === opened.at(-1)) {
            opened.pop();
            await popped.close();
          }
          continue;
        }
        const parent = last(chain);
        if (!held(join(parent.path, part))) return left;
        if (part.includes("\0")) return "does not exist";
        const found = await parent.look(part);
        if (found.state === "symlink") return "goes through a symlink";
        if (found.state === "error") return `cannot be read (${found.code})`;
        if (found.state === "missing") return "does not exist";
        if (index === parts.length - 1) {
          name = part;
          continue;
        }
        if (found.state !== "directory") return "does not exist";
        if (chain.length >= MAX_FOLDER_DEPTH) return TOO_DEEP;
        try {
          const folder = await parent.child(part);
          opened.push(folder);
          chain.push(folder);
        } catch (error) {
          return `changed while it was read (${errorCode(error)})`;
        }
      }
      const path = name === undefined ? last(chain).path : join(last(chain).path, name);
      if (!held(path)) return left;
      await use({ chain, name, path });
      return undefined;
    } finally {
      for (const folder of opened) await folder.close();
    }
  }

  /** The `.git` of a nested repository or submodule, in the last folder of `chain`. */
  private async nestedGit(chain: Chain): Promise<void> {
    const folder = last(chain);
    const path = join(folder.path, ".git");
    const found = await folder.look(".git");
    if (found.state === "directory") {
      await this.enter(folder, ".git", (git) => this.gitDir([...chain, git]));
      return;
    }
    if (found.state !== "file") {
      this.add("git_dir", path, "is neither a folder nor a gitfile");
      return;
    }
    let text: string;
    try {
      text = await folder.readText(".git");
    } catch (error) {
      this.unreadable(path, errorCode(error));
      return;
    }
    // A submodule's gitfile points into .git/modules.
    const target = /^gitdir: (.+?)[\r\n]*$/.exec(text)?.[1];
    const modules = join(this.root, ".git", "modules") + sep;
    let inside = false;
    if (target !== undefined) {
      this.reportAs = path;
      try {
        await this.follow(chain, target, false, async (end) => {
          if (!end.path.startsWith(modules)) return;
          inside = true;
          // git reads whatever the gitfile names; a repository checked already is skipped.
          if (end.name === undefined) {
            await this.gitDir(end.chain);
          } else {
            await this.enter(last(end.chain), end.name, (git) => this.gitDir([...end.chain, git]));
          }
        });
      } finally {
        this.reportAs = undefined;
      }
    }
    if (!inside) {
      this.add("git_dir", path, "is a gitfile that does not point into .git/modules");
    }
  }

  /**
   * Looks through the work tree for other repositories. git runs in a
   * submodule, and the owner may `cd` into any folder, so each gets the same
   * checks. A bare repository needs no `.git` to be found by git.
   */
  async workTree(chain: Chain): Promise<void> {
    const folder = last(chain);
    let entries: Dirent[];
    try {
      entries = await folder.entries();
    } catch (error) {
      this.unreadable(folder.path, errorCode(error));
      return;
    }
    this.seen += entries.length;
    if (this.seen > this.maxEntries) {
      if (!this.tooMany) {
        this.tooMany = true;
        this.add(
          "limit",
          this.root,
          `holds more than ${this.maxEntries} files; not all were searched`,
        );
      }
      return;
    }
    const names = new Set(entries.map((entry) => entry.name));
    if (
      names.has("HEAD") &&
      (names.has("commondir") || (names.has("objects") && names.has("refs")))
    ) {
      await this.gitDir(chain);
    }
    for (const entry of entries) {
      if (this.tooMany) return;
      if (entry.name === ".git") {
        if (chain.length > 1) await this.nestedGit(chain);
      } else if (entry.isDirectory()) {
        if (chain.length >= MAX_FOLDER_DEPTH) {
          this.add(
            "limit",
            join(folder.path, entry.name),
            "is too many folders deep to be searched",
          );
          continue;
        }
        await this.enter(folder, entry.name, (child) => this.workTree([...chain, child]));
      }
    }
  }

  /** The clone's own `.git`, which must be a plain folder. A `plain` project folder may have none. */
  async topGit(root: Folder, plain: boolean): Promise<void> {
    const path = join(root.path, ".git");
    const found = await root.look(".git");
    if (found.state === "directory") {
      await this.enter(root, ".git", (git) => this.gitDir([root, git], !plain));
    } else if (found.state === "missing") {
      if (!plain) this.add("git_dir", path, "there is no .git folder here");
    } else if (found.state === "error") {
      this.unreadable(path, found.code);
    } else if (found.state === "symlink") {
      this.add("git_dir", path, ".git is a symlink");
    } else {
      // Where a gitfile points is not shown: it is text of the clone's.
      this.add("git_dir", path, ".git is a file, not a folder");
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
  const scan = new CloneScan(
    root,
    options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    expectedProject(root, options.expectedRepo),
  );
  const at = options.openAt ?? root;
  const found = await look(at);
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
  let folder: Folder;
  try {
    folder = await Folder.open(at, root);
  } catch (error) {
    scan.unreadable(root, errorCode(error));
    return { findings: scan.findings };
  }
  try {
    await scan.topGit(folder, options.plain === true);
    await scan.workTree([folder]);
  } finally {
    await folder.close();
  }
  return { findings: scan.findings };
}
