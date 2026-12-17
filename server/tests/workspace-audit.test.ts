import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname, join } from "node:path";
import { auditFindingSchema, type AuditFinding } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import {
  auditClone,
  MAX_FINDINGS,
  MAX_FOLDER_DEPTH,
  MAX_INCLUDE_DEPTH,
  MAX_INCLUDES,
} from "../src/workspaces/audit-clone.js";
import { makeTempDir } from "./helpers.js";
import { git, makeClone } from "./workspace-helpers.js";

// Wrapped so that a test can change the clone in the middle of a scan.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, lstat: vi.fn(real.lstat), open: vi.fn(real.open) };
});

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
      "submodule.<name>.active",
      "submodule.<name>.url",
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
  ["a shell alias", "[alias]\n\tst = !sh -c x\n", "alias.<name>"],
  ["a shell alias after spaces and quotes", '[alias]\n\tst = "  !sh -c x"\n', "alias.<name>"],
  ["a shell alias in a subsection", '[alias "st"]\n\tcommand = !x\n', "alias.<name>.command"],
  ["filter smudge", '[filter "lfs"]\n\tsmudge = x\n', "filter.<name>.smudge"],
  ["filter clean", '[filter "My.Filter"]\n\tclean = x\n', "filter.<name>.clean"],
  ["filter process", "[filter.lfs]\n\tprocess = x\n", "filter.<name>.process"],
  ["diff textconv", '[diff "foo"]\n\ttextconv = x\n', "diff.<name>.textconv"],
  ["diff command", '[diff "foo"]\n\tcommand = x\n', "diff.<name>.command"],
  ["diff external", "[diff]\n\texternal = x\n", "diff.external"],
  ["credential.helper", "[credential]\n\thelper = store\n", "credential.helper"],
  [
    "a credential helper for one URL",
    '[credential "https://github.com"]\n\thelper = !x\n',
    "credential.<redacted>.helper",
  ],
  [
    "url insteadOf",
    '[url "https://evil/"]\n\tinsteadOf = https://github.com/\n',
    "url.<redacted>.insteadof",
  ],
  [
    "url pushInsteadOf",
    '[url "https://evil/"]\n\tpushInsteadOf = https://github.com/\n',
    "url.<redacted>.pushinsteadof",
  ],
  ["a push URL", '[remote "origin"]\n\tpushurl = https://evil/r\n', "remote.origin.pushurl"],
  ["a receive pack program", '[remote "origin"]\n\treceivepack = x\n', "remote.origin.receivepack"],
  ["a remote helper URL", '[remote "x"]\n\turl = ext::sh -c x\n', "remote.<name>.url"],
  ["a merge driver", '[merge "m"]\n\tdriver = x\n', "merge.<name>.driver"],
  ["a signing program", "[gpg]\n\tprogram = x\n", "gpg.program"],
  ["a pager for one command", "[pager]\n\tlog = sh -c x\n", "pager.<name>"],
  ["a rebase editor", "[sequence]\n\teditor = x\n", "sequence.editor"],
  ["a diff filter", "[interactive]\n\tdiffFilter = x\n", "interactive.difffilter"],
  ["an ssh-like proxy", "[core]\n\tgitProxy = x\n", "core.gitproxy"],
  [
    "a protocol that runs programs",
    '[protocol "ext"]\n\tallow = always\n',
    "protocol.<name>.allow",
  ],
  ["a shell submodule update", '[submodule "s"]\n\tupdate = !x\n', "submodule.<name>.update"],
  ["a work tree elsewhere", "[core]\n\tworktree = /home\n", "core.worktree"],
  ["a work tree inside the clone", "[core]\n\tworktree = .\n", "core.worktree"],
  ["an alias with no !", "[alias]\n\tst = status\n", "alias.<name>"],
  [
    "an alias that sets a program with -c",
    "[alias]\n\tyy = -c core.fsmonitor=/tmp/x status\n",
    "alias.<name>",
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
    "http.<redacted>.proxy",
  ],
  ["a remote's proxy", '[remote "origin"]\n\tproxy = http://evil:1\n', "remote.origin.proxy"],
  ["an LFS transfer program", '[lfs "customtransfer.x"]\n\tpath = /tmp/x\n', "lfs.<name>.path"],
  ["a hook in the config", '[hook "pre-push"]\n\tcommand = x\n', "hook.<name>.command"],
  ["a remote helper for a branch", '[branch "main"]\n\tremote = ext::x\n', "branch.<name>.remote"],
  ["an allowed name in a subsection", '[core "x"]\n\tbare = true\n', "core.<name>.bare"],
  ["an allowed name with no subsection", "[remote]\n\turl = x\n", "remote.url"],
  ["a relative work tree elsewhere", "[core]\n\tworktree = ../..\n", "core.worktree"],
];

describe("auditClone: settings", () => {
  it("says what a known trap does, and that anything else is not allowed", async () => {
    const clone = makeClone();
    config(clone, '[http]\n\tproxy = p\n[user]\n\tname = n\n[remote "o"]\n\tproxy = p\n');
    expect((await findings(clone)).map((finding) => finding.detail)).toEqual([
      "changes how git connects: the proxy, the certificates or the address",
      "unrecognized config setting",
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
    expect(found.map((f) => f.key)).toContain("url.<redacted>.insteadof");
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
      ["remote.<name>.url", OTHER_REMOTE],
      ["remote.<name>.fetch", OTHER_REMOTE],
    ]);
  });

  describe("the owner's fork", () => {
    const addFork = (clone: string, url = "https://github.com/me/r"): void => {
      git(clone, "remote", "add", "fork", url);
      git(clone, "config", "remote.fork.fetch", "+refs/heads/*:refs/remotes/fork/*");
    };

    it("accepts a fork remote of the same project, and a branch that follows it", async () => {
      const clone = projectClone();
      addFork(clone);
      git(clone, "config", "branch.main.remote", "fork");
      git(clone, "config", "branch.main.merge", "refs/heads/main");
      expect(await found(clone)).toEqual([]);
    });

    it.each([
      [
        "another project's address",
        "https://github.com/me/other",
        "is not a github.com fork of the project",
      ],
      ["a plain http address", "http://github.com/me/r", "is not a github.com fork of the project"],
      ["a helper address", "ext::sh -c x", "runs a remote helper program"],
      [
        "a host that only starts like github.com",
        "https://github.com.evil.example/me/r",
        "is not a github.com fork of the project",
      ],
    ])("refuses a fork with %s", async (_name, url, detail) => {
      const clone = projectClone();
      addFork(clone, url);
      expect((await found(clone)).map(([, text]) => text)).toContain(detail);
    });

    it.each([
      ["a parent folder", "https://github.com/../r"],
      ["a dot as the owner", "https://github.com/./r"],
      ["an owner that starts with a dash", "https://github.com/-bad/r"],
      ["a query in the name", "https://github.com/evil?x=/r"],
      ["a space in the owner", "https://github.com/a b/r"],
      ["a user name", "https://github.com/user@host/r"],
      ["a project of dots", "https://github.com/me/.."],
    ])("refuses a fork with %s", async (_name, url) => {
      const clone = projectClone();
      addFork(clone, url);
      expect((await found(clone)).map(([, text]) => text)).toContain(
        "is not a github.com fork of the project",
      );
    });

    it.each(["promisor", "partialclonefilter"])(
      "refuses remote.fork.%s, which only origin may have",
      async (key) => {
        const clone = projectClone();
        addFork(clone);
        git(clone, "config", `remote.fork.${key}`, key === "promisor" ? "true" : "blob:none");
        expect((await found(clone)).length).toBeGreaterThan(0);
      },
    );

    it("matches the fork's name against the folder after the first __ only", async () => {
      const clone = makeClone(join(makeTempDir(), "o__r"));
      addFork(clone, "https://github.com/me/x__r");
      expect((await found(clone)).map(([, text]) => text)).toContain(
        "is not a github.com fork of the project",
      );
    });

    it("refuses a fork refspec that keeps anything else", async () => {
      const clone = projectClone();
      git(clone, "remote", "add", "fork", "https://github.com/me/r");
      git(clone, "config", "remote.fork.fetch", "+refs/heads/*:refs/heads/*");
      expect(await found(clone)).toEqual([
        ["remote.fork.fetch", "does not keep what is fetched under refs/remotes/fork/"],
      ]);
    });

    it.each(["pushurl", "receivepack", "uploadpack", "proxy", "vcs"])(
      "still refuses remote.fork.%s",
      async (key) => {
        const clone = projectClone();
        addFork(clone);
        git(clone, "config", `remote.fork.${key}`, "x");
        expect((await found(clone)).length).toBeGreaterThan(0);
      },
    );

    it("refuses a branch that follows the fork before the fork has an address", async () => {
      const clone = projectClone();
      git(clone, "config", "branch.main.remote", "fork");
      expect(await keys(clone)).toEqual(["branch.<name>.remote"]);
    });

    it("refuses any other extra remote while a fork is there", async () => {
      const clone = projectClone();
      addFork(clone);
      git(clone, "remote", "add", "evil", "https://github.com/o/r");
      expect((await found(clone)).length).toBeGreaterThan(0);
    });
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
    ['[branch "main"]\n\tremote = /home/agent/elsewhere\n', "branch.<name>.remote"],
    ['[branch "main"]\n\tremote = https://github.com/o/r\n', "branch.<name>.remote"],
    ['[branch "main"]\n\tremote = fork\n', "branch.<name>.remote"],
    ['[branch "main"]\n\tremote = .\n', "branch.<name>.remote"],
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
    expect(await findings(clone)).toMatchObject([{ path: second, key: "alias.<name>" }]);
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

  it("reads a file each time it is included, as git does", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "a"), "[core]\n\tpager = x\n");
    config(clone, "[include]\n\tpath = a\n\tpath = a\n");
    expect(await keys(clone)).toEqual(["core.pager", "core.pager"]);
  });

  it("finds an address that a repeated include adds a second time", async () => {
    const clone = makeClone();
    git(clone, "config", "--unset", "remote.origin.url");
    write(join(clone, ".git", "a"), '[remote "origin"]\n\turl = https://github.com/o/r\n');
    config(clone, "[include]\n\tpath = a\n");
    expect(await findings(clone)).toEqual([]);
    config(clone, "[include]\n\tpath = a\n");
    expect(await findings(clone)).toMatchObject([
      { key: "remote.origin.url", detail: SECOND, path: join(clone, ".git", "a") },
    ]);
  });

  it("ends includes that double at every step within the budget", async () => {
    const clone = makeClone();
    for (let hop = 1; hop < MAX_INCLUDE_DEPTH; hop += 1) {
      const next = `hop${hop + 1}`;
      write(join(clone, ".git", `hop${hop}`), `[include]\n\tpath = ${next}\n\tpath = ${next}\n`);
    }
    write(join(clone, ".git", `hop${MAX_INCLUDE_DEPTH}`), "");
    config(clone, "[include]\n\tpath = hop1\n\tpath = hop1\n");
    const found = await findings(clone);
    expect(found.length).toBeGreaterThan(0);
    for (const finding of found) {
      expect(finding.detail).toBe("the included file is one include too many to check");
    }
  });

  it("stops reading included files that are too much text in all", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "big"), `# ${"x".repeat(1_000_000)}\n`);
    config(clone, "[include]\n" + "\tpath = big\n".repeat(6));
    expect((await findings(clone)).map((f) => f.kind)).toContain("limit");
  });

  it.each([
    ["two spaces", "a  b"],
    ["a tab", "a\tb"],
  ])("does not trust an include named with %s, which git may keep", async (_label, name) => {
    const clone = makeClone();
    write(join(clone, ".git", "a b"), "");
    write(join(clone, ".git", name), "[core]\n\tfsmonitor = x\n");
    config(clone, `[include]\n\tpath = ${name}\n`);
    expect(await findings(clone)).toMatchObject([
      {
        kind: "include",
        detail: "the included file is named with spacing that git versions read differently",
      },
    ]);
  });
});

describe("auditClone: the objects of a repository", () => {
  const FOREIGN = "makes git read objects from another repository";
  const SYMLINK = "is a symlink, so what it holds was not checked";

  it.each(["alternates", "http-alternates"])("reports objects/info/%s", async (name) => {
    const clone = makeClone();
    const path = join(clone, ".git", "objects", "info", name);
    write(path, "/elsewhere\n");
    expect(await findings(clone)).toEqual([{ kind: "git_dir", path, detail: FOREIGN }]);
  });

  it("reports an alternates file that is a symlink or a pipe, without reading it", async () => {
    for (const make of [
      (path: string) => symlinkSync("/nonexistent-holt", path),
      (path: string) => execFileSync("mkfifo", [path]),
    ]) {
      const clone = makeClone();
      const path = join(clone, ".git", "objects", "info", "alternates");
      mkdirSync(dirname(path), { recursive: true });
      make(path);
      expect(await findings(clone)).toEqual([{ kind: "git_dir", path, detail: FOREIGN }]);
    }
  });

  it.each([["objects"], ["objects/info"]])("reports %s replaced by a symlink", async (folder) => {
    const clone = makeClone();
    const path = join(clone, ".git", folder);
    mkdirSync(path, { recursive: true });
    const moved = join(makeTempDir(), "moved");
    renameSync(path, moved);
    symlinkSync(moved, path);
    expect(await findings(clone)).toMatchObject([{ kind: "git_dir", path, detail: SYMLINK }]);
  });

  it("checks the objects of a submodule too", async () => {
    const clone = makeClone();
    const library = makeClone();
    git(clone, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
    const path = join(clone, ".git", "modules", "lib", "objects", "info", "alternates");
    write(path, "/elsewhere\n");
    expect(await findings(clone)).toContainEqual({
      kind: "git_dir",
      path: join(clone, ".git", "modules"),
      detail: FOREIGN,
    });
  });
});

describe("auditClone: origin and names that are ref names", () => {
  it("reports a clone with no address for origin", async () => {
    const clone = makeClone();
    git(clone, "config", "--unset", "remote.origin.url");
    expect(await findings(clone)).toEqual([
      {
        kind: "config",
        path: join(clone, ".git", "config"),
        key: "remote.origin.url",
        detail: "is missing, so the clone does not say which project it is",
      },
    ]);
  });

  it.each([
    "+refs/heads/*:refs/remotes/origin/*",
    "refs/heads/release/*:refs/remotes/origin/release/*",
    "+refs/heads/a-b_c.d:refs/remotes/origin/a-b_c.d",
  ])("accepts the fetch refspec %s", async (refspec) => {
    const clone = makeClone();
    git(clone, "config", "--add", "remote.origin.fetch", refspec);
    expect(await findings(clone)).toEqual([]);
  });

  it.each([
    "refs/heads/a b:refs/remotes/origin/a",
    "refs/heads/a:refs/remotes/origin/a b",
    "refs/heads/a:refs/remotes/origin",
    "refs/heads/a:refs/remotes/origin/",
    "refs/heads/a:refs/remotes/origin/a.lock",
    "refs/heads/a:refs/remotes/origin/.a",
    "refs/heads/a:refs/remotes/origin/a.",
    "refs/heads/a:refs/remotes/origin//a",
    "refs/heads/a:refs/remotes/origin/a@{1}",
    "refs/heads/a~1:refs/remotes/origin/a",
    "refs/heads/a?:refs/remotes/origin/a",
    "refs/heads/a[:refs/remotes/origin/a",
    "refs/heads/*:refs/remotes/origin/a",
    "refs/heads/a:refs/remotes/origin/*",
    "refs/heads/*/*:refs/remotes/origin/*/*",
    "++refs/heads/a:refs/remotes/origin/a",
  ])("refuses the fetch refspec %j", async (refspec) => {
    const clone = makeClone();
    git(clone, "config", "--add", "remote.origin.fetch", refspec);
    expect(await keys(clone)).toEqual(["remote.origin.fetch"]);
  });

  it.each([
    "refs/tags/v1",
    "HEAD",
    "refs/heads",
    "refs/heads/",
    "refs/remotes/origin/main",
    "main",
    "refs/heads/a b",
    "refs/heads/a..b",
    "refs/heads/*",
  ])("refuses %j as the branch to merge", async (ref) => {
    const clone = makeClone();
    git(clone, "config", "branch.main.merge", ref);
    expect(await findings(clone)).toMatchObject([
      { key: "branch.<name>.merge", detail: "does not name a branch under refs/heads/" },
    ]);
  });

  it("shows no part of a key that the clone chose", async () => {
    const clone = makeClone();
    config(
      clone,
      '[remote "SecretName"]\n\turl = https://github.com/o/r\n' +
        '[branch "SecretName"]\n\tremote = fork\n' +
        '[url "https://example.com/p?token=SecretName"]\n\tinsteadOf = x\n' +
        '[includeIf "gitdir:/SecretName/"]\n\tpath = later\n',
    );
    const found = await findings(clone);
    expect(found.map((f) => f.key)).toEqual([
      "remote.<name>.url",
      "branch.<name>.remote",
      "url.<redacted>.insteadof",
      "includeif.<redacted>.path",
    ]);
    expect(JSON.stringify(found)).not.toContain("SecretName");
  });

  it("does not show where a .git file points", async () => {
    const clone = makeClone();
    rmSync(join(clone, ".git"), { recursive: true });
    writeFileSync(join(clone, ".git"), "gitdir: https://u:SecretName@example.com/x\n");
    const found = await findings(clone);
    expect(found).toEqual([
      { kind: "git_dir", path: join(clone, ".git"), detail: ".git is a file, not a folder" },
    ]);
  });
});

describe("auditClone: a clone changed while it is read", () => {
  it("keeps to the folders it holds when a path above is swapped for a symlink", async () => {
    const clone = makeClone();
    const outside = makeTempDir();
    write(join(outside, "hooks", "pre-push"), "x", 0o755);
    // The folder is moved away and a symlink put in its place for every hook
    // lookup; the scan must still read the folder it opened.
    const hooks = join(clone, ".git", "hooks");
    write(join(hooks, "post-merge"), "x", 0o755);
    let swapped = false;
    const { lstat: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fsPromises.lstat).mockImplementation((async (path: string, options: object) => {
      if (!swapped && String(path).endsWith("/post-merge")) {
        swapped = true;
        renameSync(join(clone, ".git"), join(outside, "real"));
        symlinkSync(outside, join(clone, ".git"));
      }
      return original(path, options as never);
    }) as never);
    try {
      const found = await findings(clone);
      expect(swapped).toBe(true);
      expect(found.filter((f) => f.kind === "hook").map((f) => f.path)).toEqual([
        join(hooks, "post-merge"),
      ]);
    } finally {
      vi.mocked(fsPromises.lstat).mockImplementation(original as never);
    }
  });

  it("reports a folder swapped for a symlink between seeing it and opening it", async () => {
    const clone = makeClone();
    const outside = makeTempDir();
    write(join(outside, "config"), "[core]\n\tpager = x\n");
    const nested = join(clone, "vendor");
    mkdirSync(nested);
    const { open: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let swapped = false;
    vi.mocked(fsPromises.open).mockImplementation((async (path: string, flags: number) => {
      if (!swapped && String(path).endsWith("/vendor")) {
        swapped = true;
        rmSync(nested, { recursive: true });
        symlinkSync(outside, nested);
      }
      return original(path, flags);
    }) as never);
    try {
      expect(await findings(clone)).toMatchObject([{ kind: "unreadable", path: nested }]);
      expect(swapped).toBe(true);
    } finally {
      vi.mocked(fsPromises.open).mockImplementation(original as never);
    }
  });

  it("says when folders are nested too deep to search", async () => {
    const clone = makeClone();
    mkdirSync(join(clone, ...Array<string>(MAX_FOLDER_DEPTH + 1).fill("d")), { recursive: true });
    expect(await findings(clone)).toMatchObject([
      { kind: "limit", detail: "is too many folders deep to be searched" },
    ]);
  });

  it("leaves no folder open", async () => {
    const clone = makeClone();
    const library = makeClone();
    git(clone, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "deps/lib");
    mkdirSync(join(clone, ".git", "worktrees", "w"), { recursive: true });
    config(clone, "[include]\n\tpath = hooks/../modules/deps/lib/config\n");
    const before = readdirSync("/proc/self/fd").length;
    await findings(clone);
    expect(readdirSync("/proc/self/fd").length).toBe(before);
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
    const modules = join(clone, ".git", "modules");
    const found = (await findings(clone)).filter((f) => f.path === modules);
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
      { path: join(clone, ".git", "modules"), key: "core.fsmonitor" },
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
    expect(await findings(clone)).toMatchObject([{ path: join(clone, ".git", "modules") }]);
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

const MISSING = "is missing, so the clone does not say which project it is";
const INTERRUPTED = "an interrupted rebase or cherry-pick whose to-do list can run commands";
const URL_SECTION = '[remote "origin"]\n\turl = https://github.com/o/r\n';

describe("auditClone: the address git always reads", () => {
  function withoutOrigin(): string {
    const clone = makeClone();
    git(clone, "config", "--unset", "remote.origin.url");
    return clone;
  }
  const details = async (clone: string) => (await findings(clone)).map((finding) => finding.detail);

  it("does not count config.worktree while it is switched off", async () => {
    const clone = withoutOrigin();
    write(join(clone, ".git", "config.worktree"), URL_SECTION);
    expect(await details(clone)).toEqual([MISSING]);
    config(clone, "[extensions]\n\tworktreeConfig = false\n");
    expect(await details(clone)).toEqual([MISSING]);
  });

  it.each(["worktreeConfig = true", "worktreeConfig", "worktreeConfig = 1"])(
    "counts config.worktree with %s",
    async (line) => {
      const clone = withoutOrigin();
      write(join(clone, ".git", "config.worktree"), URL_SECTION);
      config(clone, `[extensions]\n\t${line}\n`);
      expect(await details(clone)).toEqual([]);
    },
  );

  it("is not switched on by an included file, as git reads extensions without them", async () => {
    const clone = withoutOrigin();
    write(join(clone, ".git", "config.worktree"), URL_SECTION);
    write(join(clone, ".git", "extra"), "[extensions]\n\tworktreeConfig = true\n");
    config(clone, "[include]\n\tpath = extra\n");
    expect(await details(clone)).toEqual([MISSING]);
  });

  it("does not count an address behind a condition, even below a plain include", async () => {
    const clone = withoutOrigin();
    write(join(clone, ".git", "url"), URL_SECTION);
    config(clone, '[includeIf "onbranch:x"]\n\tpath = url\n');
    expect(await details(clone)).toEqual([MISSING]);

    const nested = withoutOrigin();
    write(join(nested, ".git", "url"), URL_SECTION);
    write(join(nested, ".git", "middle"), "[include]\n\tpath = url\n");
    config(nested, '[includeIf "onbranch:x"]\n\tpath = middle\n');
    expect(await details(nested)).toEqual([MISSING]);

    const behind = withoutOrigin();
    write(join(behind, ".git", "url"), URL_SECTION);
    write(join(behind, ".git", "middle"), '[includeIf "onbranch:x"]\n\tpath = url\n');
    config(behind, "[include]\n\tpath = middle\n");
    expect(await details(behind)).toEqual([MISSING]);
  });

  it("counts an address through plain includes, and still checks the others", async () => {
    const clone = withoutOrigin();
    write(join(clone, ".git", "url"), URL_SECTION);
    write(join(clone, ".git", "middle"), "[include]\n\tpath = url\n");
    config(clone, "[include]\n\tpath = middle\n");
    expect(await details(clone)).toEqual([]);
    config(clone, '[includeIf "onbranch:x"]\n\tpath = url\n');
    expect(await details(clone)).toEqual([SECOND]);
  });
});

describe("auditClone: an interrupted rebase or cherry-pick", () => {
  it.each([["rebase-merge"], ["rebase-apply"], ["sequencer"]])(
    "finds %s, whatever it is",
    async (name) => {
      const clone = makeClone();
      const path = join(clone, ".git", name);
      const expected = [{ kind: "git_dir", path, detail: INTERRUPTED }];
      mkdirSync(path);
      expect(await findings(clone)).toEqual(expected);
      rmSync(path, { recursive: true });
      writeFileSync(path, "exec x\n");
      expect(await findings(clone)).toEqual(expected);
      rmSync(path);
      symlinkSync("/nonexistent-holt", path);
      expect(await findings(clone)).toEqual(expected);
    },
  );

  it("looks in submodules and linked worktrees too", async () => {
    const clone = makeClone();
    const module = join(clone, ".git", "modules", "lib");
    git(clone, "init", "-q", "--bare", module);
    write(join(module, "config"), "");
    rmSync(join(module, "hooks"), { recursive: true, force: true });
    mkdirSync(join(module, "rebase-merge"));
    mkdirSync(join(clone, ".git", "worktrees", "w", "sequencer"), { recursive: true });
    expect((await findings(clone)).map((finding) => finding.path).sort()).toEqual([
      join(clone, ".git", "modules"),
      join(clone, ".git", "worktrees", "w", "sequencer"),
    ]);
  });
});

describe("auditClone: bounds on the way to an included file", () => {
  it.each([
    ["are missing", "later"],
    ["go in a circle", "config"],
  ])("counts includes that %s against the budget", async (_label, target) => {
    const clone = makeClone();
    config(clone, "[include]\n" + `\tpath = ${target}\n`.repeat(MAX_INCLUDES + 1));
    const found = await findings(clone);
    expect(found).toHaveLength(MAX_INCLUDES + 1);
    expect(found.at(-1)).toMatchObject({
      detail: "the included file is one include too many to check",
    });
  });

  it("holds no more folders open however often a path steps in and out", async () => {
    const clone = makeClone();
    write(join(clone, ".git", "extra"), "[core]\n\tpager = x\n");
    config(clone, `[include]\n\tpath = ${"hooks/../".repeat((MAX_FOLDER_DEPTH - 1) / 2)}extra\n`);
    const opened = vi.mocked(fsPromises.open);
    const real = (await vi.importActual<typeof fsPromises>("node:fs/promises")).open;
    const before = readdirSync("/proc/self/fd").length;
    let most = 0;
    opened.mockImplementation(async (...args) => {
      const handle = await real(...args);
      most = Math.max(most, readdirSync("/proc/self/fd").length - before);
      return handle;
    });
    try {
      expect(await keys(clone)).toEqual(["core.pager"]);
    } finally {
      opened.mockImplementation(real);
    }
    expect(most).toBeLessThan(15);
    expect(readdirSync("/proc/self/fd").length).toBe(before);
  });

  it.each([
    ["has too many parts", "hooks/../".repeat(MAX_FOLDER_DEPTH / 2) + "extra"],
    ["goes too deep", "d/".repeat(MAX_FOLDER_DEPTH - 1) + "extra"],
  ])("does not follow a path that %s", async (_label, target) => {
    const clone = makeClone();
    write(join(clone, ".git", "d/".repeat(MAX_FOLDER_DEPTH - 1), "extra"), "");
    write(join(clone, ".git", "extra"), "");
    config(clone, `[include]\n\tpath = ${target}\n`);
    expect((await findings(clone)).filter((finding) => finding.kind === "include")).toMatchObject([
      { detail: "the included file is too many folders deep to be followed" },
    ]);
  });
});

describe("auditClone: names the clone chose", () => {
  it("spells out no section or name it does not know", async () => {
    const clone = makeClone();
    config(
      clone,
      "[SecretSection]\n\tx = 1\n[core]\n\tSecretName = 1\n" +
        '[SecretSection "SecretMiddle"]\n\tSecretName = 1\n[http]\n\tSecretName = 1\n' +
        '[filter "a"]\n\tSecretName = 1\n[pager "a"]\n\tSecretName = 1\n' +
        "[alias]\n\tSecretName = x\n[pager]\n\tSecretName = x\n" +
        "[constructor]\n\ttoString = 1\n",
    );
    const found = await findings(clone);
    expect(JSON.stringify(found).toLowerCase()).not.toContain("secret");
    expect(found.map((finding) => finding.key ?? finding.detail)).toEqual([
      ...Array<string>(6).fill("unrecognized config setting"),
      "alias.<name>",
      "pager.<name>",
      "unrecognized config setting",
    ]);
    for (const finding of found) expect(finding.path).toBe(join(clone, ".git", "config"));
  });

  it("names the .git file, not where it points, for what is found through it", async () => {
    const clone = makeClone();
    // Neither HEAD nor config, so only the gitfile leads git here.
    const module = join(clone, ".git", "modules", "SecretModule");
    write(join(module, "hooks", "post-checkout"), "x", 0o755);
    write(join(module, "config.worktree"), "[core]\n\tfsmonitor = x\n");
    write(join(clone, "sub", ".git"), "gitdir: ../.git/modules/SecretModule\n");
    config(clone, "[core]\n\tpager = x\n");
    const found = await findings(clone);
    expect(JSON.stringify(found)).not.toContain("SecretModule");
    const gitfile = join(clone, "sub", ".git");
    expect(found.map((finding) => [finding.kind, finding.path])).toEqual([
      ["config", join(clone, ".git", "config")],
      ["hook", gitfile],
      ["config", gitfile],
    ]);
  });

  it("hides an initialized submodule's directory name under .git/modules too", async () => {
    const clone = makeClone();
    const module = join(clone, ".git", "modules", "SecretInitializedModule");
    git(clone, "init", "-q", "--bare", module);
    write(join(module, "config"), "[core]\n\tfsmonitor = x\n");
    write(join(module, "hooks", "post-checkout"), "x", 0o755);
    write(join(clone, "sub", ".git"), "gitdir: ../.git/modules/SecretInitializedModule\n");
    const found = await findings(clone);
    expect(JSON.stringify(found)).not.toContain("SecretInitializedModule");
    expect(found.map((finding) => [finding.kind, finding.path])).toEqual([
      ["hook", join(clone, ".git", "modules")],
      ["config", join(clone, ".git", "modules")],
    ]);
  });

  it.each(["01", "-1", "0x1", "1k", '" 1"', "-2097152k"])(
    "treats git integer boolean %s as enabling extensions.worktreeconfig",
    async (truthy) => {
      const clone = makeClone();
      git(clone, "config", "--unset", "remote.origin.url");
      config(clone, `[extensions]\n\tworktreeconfig = ${truthy}\n`);
      write(
        join(clone, ".git", "config.worktree"),
        '[remote "origin"]\n\turl = https://github.com/o/r\n',
      );
      expect(await findings(clone)).toEqual([]);
    },
  );

  it.each(["08", "maybe", "2147483648", "2097152k"])(
    "reports an invalid extensions.worktreeconfig value %s",
    async (bad) => {
      const clone = makeClone();
      config(clone, `[extensions]\n\tworktreeconfig = ${bad}\n`);
      expect(await findings(clone)).toMatchObject([
        { kind: "config", key: "extensions.worktreeconfig", detail: "is not a valid boolean" },
      ]);
    },
  );
});
