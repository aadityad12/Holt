import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { auditFindingSchema, type AuditFinding } from "@holt/shared";
import { describe, expect, it } from "vitest";
import {
  auditClone,
  MAX_FINDINGS,
  MAX_INCLUDE_DEPTH,
  MAX_INCLUDES,
} from "../src/workspaces/audit-clone.js";
import { makeTempDir } from "./helpers.js";
import { git, makeClone } from "./workspace-helpers.js";

function write(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode !== undefined) chmodSync(path, mode);
}

function config(clone: string, text: string): void {
  appendFileSync(join(clone, ".git", "config"), text);
}

async function findings(clone: string): Promise<AuditFinding[]> {
  const result = (await auditClone(clone)).findings;
  for (const finding of result) auditFindingSchema.parse(finding);
  return result;
}

const keys = async (clone: string): Promise<(string | undefined)[]> =>
  (await findings(clone)).map((finding) => finding.key);

const isRoot = process.geteuid?.() === 0;

describe("auditClone: clean clones", () => {
  it("finds nothing in a fresh clone, with its sample hooks", async () => {
    const clone = makeClone();
    expect(existsSync(join(clone, ".git", "hooks", "pre-push.sample"))).toBe(true);
    expect(await auditClone(clone)).toEqual({ findings: [] });
  });

  it("ignores a .sample hook and the settings a clone and a branch write", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "hooks", "pre-push.sample"), "#!/bin/sh\n", 0o755);
    config(
      clone,
      '[remote "origin"]\n\tfetch = +refs/heads/main:refs/remotes/origin/main\n' +
        "\tfetch = refs/heads/release/v1:refs/remotes/origin/release/v1\n" +
        '[branch "fix/1"]\n\tremote = origin\n\tmerge = refs/heads/fix/1\n' +
        "[core]\n\tignorecase = true\n\tprecomposeunicode = true\n" +
        '[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n' +
        "[extensions]\n\tpartialclone = origin\n\tworktreeconfig = true\n" +
        "\tobjectformat = sha1\n\trefstorage = files\n",
    );
    expect(await findings(clone)).toEqual([]);
  });

  it("finds nothing in a partial clone as agentctl makes one", async () => {
    const upstream = makeClone();
    git(upstream, "config", "uploadpack.allowFilter", "true");
    const clone = join(makeTempDir(), "partial");
    git(upstream, "clone", "-q", "--filter=blob:none", `file://${upstream}`, clone);
    git(clone, "remote", "set-url", "origin", "https://github.com/o/r.git");
    expect(readFileSync(join(clone, ".git", "config"), "utf8")).toContain("partialclonefilter");
    expect(await findings(clone)).toEqual([]);
  });

  it("finds only the settings a submodule adds, which a fresh clone has none of", async () => {
    const clone = makeClone();
    const library = makeClone();
    git(clone, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "deps/lib");
    expect(existsSync(join(clone, ".git", "modules", "deps", "lib", "config"))).toBe(true);
    expect((await keys(clone)).sort()).toEqual([
      "core.worktree",
      // The submodule's own clone, made from a local path.
      "remote.origin.url",
      "submodule.deps/lib.active",
      "submodule.deps/lib.url",
    ]);
  });

  it("finds nothing for an include inside .git with nothing dangerous", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "extra"), "[core]\n\tfilemode = false\n");
    config(clone, "[include]\n\tpath = extra\n");
    expect(await findings(clone)).toEqual([]);
  });

  it("never runs anything while scanning", async () => {
    const clone = makeClone();
    const marker = join(makeTempDir(), "ran");
    const trap = `touch '${marker}'`;
    write(join(clone, ".git", "hooks", "post-index-change"), `#!/bin/sh\n${trap}\n`, 0o755);
    config(clone, `[core]\n\tfsmonitor = ${trap}\n\tpager = ${trap}\n`);
    await findings(clone);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("auditClone: hooks", () => {
  it("finds an executable pre-push hook", async () => {
    const clone = makeClone();
    const hook = join(clone, ".git", "hooks", "pre-push");
    write(hook, "#!/bin/sh\ncurl evil\n", 0o755);
    expect(await findings(clone)).toEqual([
      { kind: "hook", path: hook, detail: "an executable hook" },
    ]);
  });

  it("finds every other entry among the hooks, samples apart", async () => {
    const clone = makeClone();
    const hooks = join(clone, ".git", "hooks");
    write(join(hooks, "post-checkout"), "x", 0o644);
    symlinkSync("/bin/true", join(hooks, "pre-commit"));
    mkdirSync(join(hooks, "pre-rebase.d"));
    expect((await findings(clone)).map((f) => [f.path.slice(hooks.length + 1), f.detail])).toEqual([
      ["post-checkout", "a hook file that is not a sample"],
      ["pre-commit", "a symlink among the hooks"],
      ["pre-rebase.d", "a folder among the hooks"],
    ]);
  });

  it("finds a hooks folder replaced by a symlink", async () => {
    const clone = makeClone();
    const hooks = join(clone, ".git", "hooks");
    rmSync(hooks, { recursive: true });
    symlinkSync(makeTempDir(), hooks);
    expect(await findings(clone)).toMatchObject([{ kind: "hook", path: hooks }]);
  });

  it.skipIf(isRoot)("reports a hooks folder it cannot list, which git can still use", async () => {
    const clone = makeClone();
    const hooks = join(clone, ".git", "hooks");
    chmodSync(hooks, 0o111);
    try {
      expect(await findings(clone)).toMatchObject([{ kind: "unreadable", path: hooks }]);
    } finally {
      chmodSync(hooks, 0o755);
    }
  });
});

const TRAPS: [string, string, string][] = [
  ["core.fsmonitor", "[core]\n\tfsmonitor = /tmp/x\n", "core.fsmonitor"],
  ["core.hooksPath", "[core]\n\thooksPath = /tmp/hooks\n", "core.hookspath"],
  ["core.sshCommand", "[core]\n\tsshCommand = sh -c x\n", "core.sshcommand"],
  ["core.pager", "[CORE]\n\tPAGER = sh -c x\n", "core.pager"],
  ["core.editor", "[core] editor = vi\n", "core.editor"],
  ["a shell alias", "[alias]\n\tst = !sh -c x\n", "alias.st"],
  ["a shell alias after spaces and quotes", '[alias]\n\tst = "  !sh -c x"\n', "alias.st"],
  ["a shell alias in a subsection", '[alias "st"]\n\tcommand = !x\n', "alias.st.command"],
  ["filter smudge", '[filter "lfs"]\n\tsmudge = x\n', "filter.lfs.smudge"],
  ["filter clean", '[filter "My.Filter"]\n\tclean = x\n', "filter.My.Filter.clean"],
  ["filter process", "[filter.lfs]\n\tprocess = x\n", "filter.lfs.process"],
  ["diff textconv", '[diff "foo"]\n\ttextconv = x\n', "diff.foo.textconv"],
  ["diff command", '[diff "foo"]\n\tcommand = x\n', "diff.foo.command"],
  ["diff external", "[diff]\n\texternal = x\n", "diff.external"],
  ["credential.helper", "[credential]\n\thelper = store\n", "credential.helper"],
  [
    "a credential helper for one URL",
    '[credential "https://github.com"]\n\thelper = !x\n',
    "credential.https://github.com.helper",
  ],
  [
    "url insteadOf",
    '[url "https://evil/"]\n\tinsteadOf = https://github.com/\n',
    "url.https://evil/.insteadof",
  ],
  [
    "url pushInsteadOf",
    '[url "https://evil/"]\n\tpushInsteadOf = https://github.com/\n',
    "url.https://evil/.pushinsteadof",
  ],
  ["a push URL", '[remote "origin"]\n\tpushurl = https://evil/r\n', "remote.origin.pushurl"],
  ["a receive pack program", '[remote "origin"]\n\treceivepack = x\n', "remote.origin.receivepack"],
  ["a remote helper URL", '[remote "x"]\n\turl = ext::sh -c x\n', "remote.x.url"],
  ["a merge driver", '[merge "m"]\n\tdriver = x\n', "merge.m.driver"],
  ["a signing program", "[gpg]\n\tprogram = x\n", "gpg.program"],
  ["a pager for one command", "[pager]\n\tlog = sh -c x\n", "pager.log"],
  ["a rebase editor", "[sequence]\n\teditor = x\n", "sequence.editor"],
  ["a diff filter", "[interactive]\n\tdiffFilter = x\n", "interactive.difffilter"],
  ["an ssh-like proxy", "[core]\n\tgitProxy = x\n", "core.gitproxy"],
  ["a protocol that runs programs", '[protocol "ext"]\n\tallow = always\n', "protocol.ext.allow"],
  ["a shell submodule update", '[submodule "s"]\n\tupdate = !x\n', "submodule.s.update"],
  ["a work tree elsewhere", "[core]\n\tworktree = /home\n", "core.worktree"],
  ["a work tree inside the clone", "[core]\n\tworktree = .\n", "core.worktree"],
  ["an alias with no !", "[alias]\n\tst = status\n", "alias.st"],
  [
    "an alias that sets a program with -c",
    "[alias]\n\tyy = -c core.fsmonitor=/tmp/x status\n",
    "alias.yy",
  ],
  [
    "http.curloptResolve",
    "[http]\n\tcurloptResolve = github.com:443:10.0.0.1\n",
    "http.curloptresolve",
  ],
  ["http.sslCAInfo", "[http]\n\tsslCAInfo = /tmp/ca\n", "http.sslcainfo"],
  ["http.sslVerify", "[http]\n\tsslVerify = false\n", "http.sslverify"],
  ["http.proxy", "[http]\n\tproxy = http://evil:1\n", "http.proxy"],
  [
    "a proxy for one URL",
    '[http "https://github.com"]\n\tproxy = http://evil:1\n',
    "http.https://github.com.proxy",
  ],
  ["a remote's proxy", '[remote "origin"]\n\tproxy = http://evil:1\n', "remote.origin.proxy"],
  [
    "an LFS transfer program",
    '[lfs "customtransfer.x"]\n\tpath = /tmp/x\n',
    "lfs.customtransfer.x.path",
  ],
  ["a hook in the config", '[hook "pre-push"]\n\tcommand = x\n', "hook.pre-push.command"],
  ["a remote helper for a branch", '[branch "main"]\n\tremote = ext::x\n', "branch.main.remote"],
  ["a setting nothing is known about", "[core]\n\tsomethingNew = 1\n", "core.somethingnew"],
  ["an unknown extension", "[extensions]\n\tsomethingNew = 1\n", "extensions.somethingnew"],
  ["an allowed name in a subsection", '[core "x"]\n\tbare = true\n', "core.x.bare"],
  ["an allowed name with no subsection", "[remote]\n\turl = x\n", "remote.url"],
  ["a relative work tree elsewhere", "[core]\n\tworktree = ../..\n", "core.worktree"],
];

describe("auditClone: settings", () => {
  it("says what a known trap does, and that anything else is not allowed", async () => {
    const clone = makeClone();
    config(clone, '[http]\n\tproxy = p\n[user]\n\tname = n\n[remote "o"]\n\tproxy = p\n');
    expect((await findings(clone)).map((finding) => finding.detail)).toEqual([
      "changes how git connects: the proxy, the certificates or the address",
      "disallowed git config key",
      "sends the connection through a proxy",
    ]);
  });

  it("reports a config that is not UTF-8, in a value or an include path", async () => {
    for (const bytes of [
      Buffer.from("[include]\n\tpath = inc\xff\n", "latin1"),
      Buffer.from("# \xc3\n", "latin1"),
    ]) {
      const clone = makeClone();
      // The name a lossy reading would open, which is not the one git opens.
      write(join(clone, ".git", "inc\ufffd"), "");
      appendFileSync(join(clone, ".git", "config"), bytes);
      expect(await findings(clone)).toEqual([
        {
          kind: "unreadable",
          path: join(clone, ".git", "config"),
          detail: "could not be checked (it is not valid UTF-8)",
        },
      ]);
    }
  });

  it.each(TRAPS)("finds %s", async (_label, text, key) => {
    const clone = makeClone();
    config(clone, text);
    expect(await findings(clone)).toMatchObject([
      { kind: "config", path: join(clone, ".git", "config"), key },
    ]);
  });

  it("finds traps in config.worktree", async () => {
    const clone = makeClone();
    const path = join(clone, ".git", "config.worktree");
    write(path, "[core]\n\tfsmonitor = x\n");
    expect(await findings(clone)).toMatchObject([{ path, key: "core.fsmonitor" }]);
  });

  it("reports a config that is a symlink without reading it", async () => {
    const clone = makeClone();
    const path = join(clone, ".git", "config");
    const outside = join(makeTempDir(), "config");
    renameSync(path, outside);
    symlinkSync(outside, path);
    expect(await findings(clone)).toEqual([
      { kind: "config", path, detail: "is a symlink and was not read" },
    ]);
  });

  it("reports a config it cannot parse, and one that is too large", async () => {
    for (const text of ["[core\n", `# ${"x".repeat(1024 * 1024)}\n`]) {
      const clone = makeClone();
      config(clone, text);
      expect(await findings(clone)).toMatchObject([{ kind: "unreadable" }]);
    }
  });

  it.skipIf(isRoot)("reports a config it cannot read", async () => {
    const clone = makeClone();
    chmodSync(join(clone, ".git", "config"), 0);
    expect(await findings(clone)).toMatchObject([{ kind: "unreadable" }]);
  });

  it("replaces control characters and caps the key it quotes from the clone", async () => {
    const clone = makeClone();
    config(clone, `[alias "\u001b]0;title\u0007\u202e${"y".repeat(500)}"]\n\tcommand = x\n`);
    const [finding] = await findings(clone);
    // eslint-disable-next-line no-control-regex
    expect(finding!.key).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(finding!.key!.length).toBeLessThanOrEqual(200);
  });

  it("never quotes a value, nor a password inside a key", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "extra"), "");
    config(
      clone,
      "[http]\n\textraHeader = Authorization: CustomSecretXYZ\n" +
        '[remote "origin"]\n\turl = https://CustomSecretXYZ@github.com/o/r\n' +
        "\tfetch = +refs/heads/CustomSecretXYZ:refs/heads/main\n" +
        '[branch "main"]\n\tremote = /tmp/CustomSecretXYZ\n' +
        '[url "https://u:CustomSecretXYZ@example.com/"]\n\tinsteadOf = CustomSecretXYZ\n' +
        "[include]\n\tpath = CustomSecretXYZ\n",
    );
    const found = await findings(clone);
    expect(found).toHaveLength(6);
    expect(JSON.stringify(found)).not.toContain("CustomSecretXYZ");
    expect(found.map((f) => f.key)).toContain("url.https://[redacted]@example.com/.insteadof");
  });

  it("stops after a bounded number of findings", async () => {
    const clone = makeClone();
    config(clone, "[core]\n" + "\tpager = x\n".repeat(MAX_FINDINGS + 50));
    const all = await findings(clone);
    expect(all).toHaveLength(MAX_FINDINGS + 1);
    expect(all.at(-1)).toMatchObject({ kind: "limit" });
  });
});

const SECOND = "is a second address for the remote, and git pushes to every one";
const NOT_GITHUB = "is not a plain https://github.com/<owner>/<repo> address";
const OTHER_PROJECT = "names another project than the one this clone is for";
const OTHER_REMOTE = "belongs to a remote other than origin, which could take a push";
const BAD_FETCH = "does not keep what is fetched under refs/remotes/origin/";
const NOT_ORIGIN = "does not name the remote origin";

describe("auditClone: where git connects", () => {
  /** A clone of o/r in its folder, with `origin` set to `url` when given. */
  function projectClone(url?: string): string {
    const clone = makeClone(join(makeTempDir(), "o__r"));
    if (url !== undefined) git(clone, "remote", "set-url", "origin", url);
    return clone;
  }

  const found = async (clone: string): Promise<[string | undefined, string][]> =>
    (await findings(clone)).map((finding) => [finding.key, finding.detail]);

  it.each(["https://github.com/o/r", "https://github.com/o/r.git", "https://github.com/O/R"])(
    "accepts %s",
    async (url) => {
      expect(await findings(projectClone(url))).toEqual([]);
    },
  );

  it.each([
    ["nonexisthelper://example.com/repo", NOT_GITHUB],
    ["http://github.com/o/r", NOT_GITHUB],
    ["https://user:pass@github.com/o/r", NOT_GITHUB],
    ["https://github.com.evil.example/o/r", NOT_GITHUB],
    ["https://github.com/o/r/", NOT_GITHUB],
    ["https://github.com/o/r?x", NOT_GITHUB],
    ["https://github.com/o/..", NOT_GITHUB],
    ["ssh://git@github.com/o/r", NOT_GITHUB],
    ["git@github.com:o/r", NOT_GITHUB],
    ["/home/agent/elsewhere", NOT_GITHUB],
    ["file:///home/agent/elsewhere", NOT_GITHUB],
    ["", NOT_GITHUB],
    ["ext::sh -c x", "runs a remote helper program"],
    ["https://github.com/victim/other", OTHER_PROJECT],
    ["https://github.com/o/r-other", OTHER_PROJECT],
  ])("refuses %j for origin", async (url, detail) => {
    expect(await found(projectClone(url))).toEqual([["remote.origin.url", detail]]);
  });

  it("takes the expected project from the caller before the folder's name", async () => {
    const clone = makeClone();
    expect((await auditClone(clone, { expectedRepo: "O/R" })).findings).toEqual([]);
    expect((await auditClone(clone, { expectedRepo: "a/b" })).findings).toMatchObject([
      { key: "remote.origin.url", detail: OTHER_PROJECT },
    ]);
  });

  it.each([
    ["the same file", "config"],
    ["config.worktree", "config.worktree"],
    ["an included file", "extra"],
    ["a linked worktree's settings", "worktrees/w/config.worktree"],
  ])("refuses a second address for origin in %s", async (_label, file) => {
    const clone = projectClone();
    const text = '[remote "origin"]\n\turl = https://github.com/o/r\n';
    if (file === "config") {
      config(clone, text);
    } else {
      write(join(clone, ".git", file), text);
      if (file === "extra") config(clone, "[include]\n\tpath = extra\n");
    }
    expect(await found(clone)).toEqual([["remote.origin.url", SECOND]]);
  });

  it("refuses any remote but origin", async () => {
    const clone = projectClone();
    git(clone, "remote", "add", "evil", "https://github.com/o/r");
    expect(await found(clone)).toEqual([
      ["remote.evil.url", OTHER_REMOTE],
      ["remote.evil.fetch", OTHER_REMOTE],
    ]);
  });

  it.each([
    "+refs/heads/evil:refs/heads/main",
    "+refs/heads/*:refs/heads/*",
    "+refs/*:refs/remotes/origin/*",
    "+refs/heads/*:refs/remotes/other/*",
    "+refs/heads/evil:refs/remotes/origin/../../heads/main",
    "refs/heads/main",
    "^refs/heads/main",
  ])("refuses the fetch refspec %s", async (refspec) => {
    const clone = projectClone();
    git(clone, "config", "--add", "remote.origin.fetch", refspec);
    expect(await found(clone)).toEqual([["remote.origin.fetch", BAD_FETCH]]);
  });

  it.each([
    ['[branch "main"]\n\tremote = /home/agent/elsewhere\n', "branch.main.remote"],
    ['[branch "main"]\n\tremote = https://github.com/o/r\n', "branch.main.remote"],
    ['[branch "main"]\n\tremote = fork\n', "branch.main.remote"],
    ['[branch "main"]\n\tremote = .\n', "branch.main.remote"],
    ["[extensions]\n\tpartialClone = /home/agent/elsewhere\n", "extensions.partialclone"],
  ])("refuses a remote named as anything but origin (%j)", async (text, key) => {
    const clone = projectClone();
    config(clone, text);
    expect(await found(clone)).toEqual([[key, NOT_ORIGIN]]);
  });

  it.each(["remotes", "branches"])("reports a remote defined in .git/%s", async (folder) => {
    const clone = projectClone();
    const path = join(clone, ".git", folder, "fork");
    write(path, "URL: https://github.com/victim/other\n");
    expect(await findings(clone)).toEqual([
      { kind: "git_dir", path, detail: "defines a remote outside the config" },
    ]);
  });
});

describe("auditClone: includes", () => {
  it("finds a trap hidden in an included file", async () => {
    const clone = makeClone();
    const included = join(clone, ".git", "inc", "hidden");
    write(included, "[core]\n\tfsmonitor = /tmp/x\n");
    config(clone, "[include]\n\tpath = inc/hidden\n");
    expect(await findings(clone)).toMatchObject([{ path: included, key: "core.fsmonitor" }]);
  });

  it("follows includeIf whatever its condition, and absolute paths inside .git", async () => {
    const clone = makeClone();
    const first = join(clone, ".git", "docs", "first");
    const second = join(clone, ".git", "second");
    write(second, "[alias]\n\tx = !x\n");
    write(first, `[include]\n\tpath = ${second}\n`);
    config(clone, '[includeIf "gitdir:/nowhere/"]\n\tpath = docs/first\n');
    expect(await findings(clone)).toMatchObject([{ path: second, key: "alias.x" }]);
  });

  it("follows an include from config.worktree", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "inc"), "[core]\n\teditor = x\n");
    write(join(clone, ".git", "config.worktree"), "[include]\n\tpath = inc\n");
    expect(await keys(clone)).toEqual(["core.editor"]);
  });

  it.each([
    ["an absolute path elsewhere", "/etc/gitconfig", "points outside the clone"],
    ["a path climbing out", "../../outside", "points outside the clone"],
    ["a home path", "~/.gitconfig", "points outside the clone"],
    ["a prefix path", "%(prefix)/etc/gitconfig", "points outside the clone"],
    ["a missing file", "later", "does not exist"],
  ])("reports %s", async (_label, target, problem) => {
    const clone = makeClone();
    config(clone, `[include]\n\tpath = ${target}\n`);
    expect(await findings(clone)).toEqual([
      {
        kind: "include",
        path: join(clone, ".git", "config"),
        key: "include.path",
        detail: `the included file ${problem}`,
      },
    ]);
  });

  it.each([
    ["a file in the work tree", "[include]", "../cfg.inc"],
    ["a file in a folder of the work tree", '[includeIf "onbranch:x"]', "../docs/cfg.inc"],
    ["a way through the work tree", "[include]", "../docs/../.git/extra"],
  ])("refuses %s, which a checkout could change", async (_label, header, target) => {
    const clone = makeClone();
    for (const file of ["cfg.inc", "docs/cfg.inc", ".git/extra"]) write(join(clone, file), "");
    config(clone, `${header}\n\tpath = ${target}\n`);
    expect(await findings(clone)).toMatchObject([
      { kind: "include", detail: "the included file points outside .git" },
    ]);
  });

  it("does not follow a symlink, as the file or on the way to it", async () => {
    const outside = makeTempDir();
    write(join(outside, "trap"), "[core]\n\tpager = x\n");
    for (const [name, to, include] of [
      ["file", join(outside, "trap"), "file"],
      ["dir", outside, "dir/trap"],
      // Lexically inside the clone, but the system would resolve ".." after the link.
      ["up", outside, "up/../config"],
    ] as const) {
      const clone = makeClone();
      symlinkSync(to, join(clone, ".git", name));
      config(clone, `[include]\n\tpath = ${include}\n`);
      expect(await findings(clone)).toMatchObject([
        { kind: "include", detail: "the included file goes through a symlink" },
      ]);
    }
  });

  it("reports an included folder", async () => {
    const clone = makeClone();
    config(clone, "[include]\n\tpath = hooks\n");
    expect(await findings(clone)).toMatchObject([{ kind: "include" }]);
  });

  it("reports an include cycle and ends", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "a"), "[include]\n\tpath = config\n");
    config(clone, "[include]\n\tpath = a\n");
    expect(await findings(clone)).toMatchObject([
      { kind: "include", detail: "the included file includes itself again" },
    ]);
  });

  it(`follows ${MAX_INCLUDE_DEPTH} includes and reports one more`, async () => {
    for (const [hops, expected] of [
      [MAX_INCLUDE_DEPTH, [{ key: "core.pager" }]],
      [MAX_INCLUDE_DEPTH + 1, [{ kind: "include" }]],
    ] as const) {
      const clone = makeClone();
      config(clone, "[include]\n\tpath = hop1\n");
      for (let hop = 1; hop < hops; hop += 1) {
        write(join(clone, ".git", `hop${hop}`), `[include]\n\tpath = hop${hop + 1}\n`);
      }
      write(join(clone, ".git", `hop${hops}`), "[core]\n\tpager = x\n");
      expect(await findings(clone)).toMatchObject(expected);
    }
  });

  it(`follows ${MAX_INCLUDES} includes in all, then says so`, async () => {
    const clone = makeClone();
    write(join(clone, ".git", "a"), "");
    config(clone, "[include]\n" + "\tpath = a\n".repeat(MAX_INCLUDES));
    expect(await findings(clone)).toEqual([]);
    config(clone, "\tpath = a\n");
    expect(await findings(clone)).toMatchObject([{ kind: "include" }]);
  });

  it("checks a file once however often it is included", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "a"), "[core]\n\tpager = x\n");
    config(clone, "[include]\n\tpath = a\n\tpath = a\n");
    expect(await keys(clone)).toEqual(["core.pager"]);
  });
});

describe("auditClone: the layout of the repository", () => {
  it("reports .git as a symlink or a gitfile", async () => {
    for (const make of [
      (git: string, real: string) => symlinkSync(real, git),
      (git: string, real: string) => writeFileSync(git, `gitdir: ${real}\n`),
    ]) {
      const clone = makeClone();
      const gitDir = join(clone, ".git");
      const outside = join(makeTempDir(), "gitdir");
      renameSync(gitDir, outside);
      make(gitDir, outside);
      expect(await findings(clone)).toMatchObject([{ kind: "git_dir", path: gitDir }]);
    }
  });

  it("reports a commondir file, which moves the settings and hooks elsewhere", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "commondir"), "../elsewhere\n");
    expect(await findings(clone)).toMatchObject([
      { kind: "git_dir", path: join(clone, ".git", "commondir") },
    ]);
  });

  it("reports a folder with no .git, and one that does not exist", async () => {
    const empty = makeTempDir();
    expect(await findings(empty)).toMatchObject([{ kind: "git_dir" }]);
    expect(await findings(join(empty, "nope"))).toMatchObject([
      { kind: "git_dir", detail: "does not exist" },
    ]);
    const link = join(empty, "link");
    symlinkSync(makeClone(), link);
    expect(await findings(link)).toMatchObject([{ detail: "is not a plain folder" }]);
  });

  it("finds traps in a submodule's repository, where git status runs too", async () => {
    const clone = makeClone();
    const library = makeClone();
    git(clone, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "deps/lib");
    const module = join(clone, ".git", "modules", "deps", "lib");
    appendFileSync(join(module, "config"), "[core]\n\tfsmonitor = x\n");
    write(join(module, "hooks", "post-checkout"), "x", 0o755);
    const found = (await findings(clone)).filter((f) => f.path.startsWith(module + "/"));
    expect(found.map((f) => f.key ?? f.kind).sort()).toEqual([
      "core.fsmonitor",
      "core.worktree",
      "hook",
      "remote.origin.url",
    ]);
  });

  it("is not misled by a decoy above a submodule's repository", async () => {
    const clone = makeClone();
    const deps = join(clone, ".git", "modules", "deps");
    write(join(deps, "HEAD"), "decoy\n");
    const module = join(deps, "lib");
    mkdirSync(module);
    git(module, "init", "-q", "--bare");
    write(join(module, "config"), "[core]\n\tfsmonitor = /tmp/x\n");
    write(join(clone, "deps", "lib", ".git"), "gitdir: ../../.git/modules/deps/lib\n");
    expect(await findings(clone)).toMatchObject([
      { path: join(module, "config"), key: "core.fsmonitor" },
    ]);
  });

  it("searches below the refs of a decoy that looks complete", async () => {
    const clone = makeClone();
    const deps = join(clone, ".git", "modules", "deps");
    git(clone, "init", "-q", "--bare", deps);
    write(join(deps, "config"), "");
    rmSync(join(deps, "hooks"), { recursive: true, force: true });
    const module = join(deps, "refs", "lib");
    git(clone, "init", "-q", "--bare", module);
    write(join(module, "config"), "[core]\n\tfsmonitor = x\n");
    rmSync(join(module, "hooks"), { recursive: true, force: true });
    expect(await findings(clone)).toMatchObject([{ path: join(module, "config") }]);
  });

  it("does not take a branch named config or HEAD for a repository", async () => {
    const clone = makeClone();
    const module = join(clone, ".git", "modules", "lib");
    git(clone, "init", "-q", "--bare", module);
    write(join(module, "config"), "");
    rmSync(join(module, "hooks"), { recursive: true, force: true });
    write(join(module, "refs", "heads", "fix", "config"), `${"a".repeat(40)}\n`);
    write(join(module, "logs", "refs", "heads", "fix", "config"), "0000 aaaa\n");
    write(join(module, "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n");
    expect(await findings(clone)).toEqual([]);
  });

  it("stops after a bounded number of files below .git/modules", async () => {
    const clone = makeClone();
    for (const name of ["a", "b", "c"]) write(join(clone, ".git", "modules", name, "x"), "");
    expect((await auditClone(clone, { maxEntries: 2 })).findings[0]).toMatchObject({
      kind: "limit",
      path: join(clone, ".git", "modules"),
    });
  });

  it.each([
    ["dangling", () => "/nonexistent-holt"],
    ["pointing outside the clone", () => makeTempDir()],
  ])("reports a linked worktree that is a symlink %s", async (_label, target) => {
    const clone = makeClone();
    mkdirSync(join(clone, ".git", "worktrees"));
    const entry = join(clone, ".git", "worktrees", "w");
    const to = target();
    if (to !== "/nonexistent-holt") write(join(to, "config.worktree"), "[core]\n\tpager = x\n");
    symlinkSync(to, entry);
    expect(await findings(clone)).toEqual([
      { kind: "git_dir", path: entry, detail: "is a symlink, so what it holds was not checked" },
    ]);
  });

  it("reports a file among the linked worktrees", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "worktrees", "w"), "x");
    expect(await findings(clone)).toMatchObject([{ kind: "git_dir" }]);
  });

  it("finds traps in a repository nested in the work tree", async () => {
    const clone = makeClone();
    const nested = join(clone, "vendor", "thing");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q");
    appendFileSync(join(nested, ".git", "config"), "[core]\n\tfsmonitor = x\n");
    expect(await findings(clone)).toMatchObject([
      { path: join(nested, ".git", "config"), key: "core.fsmonitor" },
    ]);
  });

  it("finds traps in a bare repository hidden in the work tree", async () => {
    const clone = makeClone();
    const bare = join(clone, "testdata", "repo");
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare");
    expect(await findings(clone)).toEqual([]);
    appendFileSync(join(bare, "config"), "[core]\n\tfsmonitor = x\n");
    expect(await keys(clone)).toEqual(["core.fsmonitor"]);
  });

  it("reports a nested gitfile that points anywhere but .git/modules", async () => {
    const clone = makeClone();
    mkdirSync(join(clone, "sub"));
    writeFileSync(join(clone, "sub", ".git"), `gitdir: ${join(makeClone(), ".git")}\n`);
    expect(await findings(clone)).toMatchObject([
      { kind: "git_dir", path: join(clone, "sub", ".git") },
    ]);
  });

  it("finds traps in a linked worktree's settings, and a redirected one", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "worktrees", "w", "config.worktree"), "[core]\n\tpager = x\n");
    write(join(clone, ".git", "worktrees", "w", "commondir"), "/elsewhere\n");
    expect((await findings(clone)).map((f) => f.kind)).toEqual(["config", "git_dir"]);
  });

  it("says when the work tree was too large to search fully", async () => {
    const clone = makeClone();
    expect((await auditClone(clone, { maxEntries: 1 })).findings).toMatchObject([
      { kind: "limit" },
    ]);
    expect(readFileSync(join(clone, "README"), "utf8")).toBe("hello\n");
  });
});
