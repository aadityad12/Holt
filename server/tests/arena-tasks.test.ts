import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArenaTaskError,
  copyHiddenTests,
  createTaskWorkspace,
  FIXED_GIT_IDENTITY,
  hashTaskFolder,
  loadArenaTask,
  loadArenaTasks,
} from "../src/arena/tasks.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "holt-arena-tasks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMinimalTask(
  root: string,
  overrides: {
    manifest?: Record<string, unknown>;
    extraStartingFiles?: Record<string, { content: string; executable?: boolean }>;
    extraHiddenFiles?: Record<string, { content: string; executable?: boolean }>;
  } = {},
): string {
  mkdirSync(join(root, "starting-point", "src"), { recursive: true });
  mkdirSync(join(root, "starting-point", "test"), { recursive: true });
  mkdirSync(join(root, "hidden-tests", "test", "hidden"), { recursive: true });

  const manifest = {
    schema_version: 1,
    id: "sample-task",
    title: "Sample task",
    summary: "Add two numbers.",
    tier: "S",
    kind: "bulk-implementation",
    time_limit_seconds: 300,
    starting_point: "starting-point",
    instructions: "instructions.md",
    hidden_tests: "hidden-tests",
    check_command: ["node", "--test", "test/hidden/check.test.mjs"],
    ...overrides.manifest,
  };
  writeFileSync(join(root, "task.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, "instructions.md"), "# Sample\nImplement `add(a, b)`.\n");
  writeFileSync(
    join(root, "starting-point", "package.json"),
    JSON.stringify({ name: "sample-task", type: "module" }),
  );
  writeFileSync(join(root, "starting-point", "src", "index.mjs"), "export const add = () => 0;\n");
  writeFileSync(
    join(root, "starting-point", "test", "example.test.mjs"),
    'import test from "node:test";\ntest("placeholder", () => {});\n',
  );
  writeFileSync(
    join(root, "hidden-tests", "test", "hidden", "check.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../../src/index.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n',
  );

  for (const [rel, spec] of Object.entries(overrides.extraStartingFiles ?? {})) {
    const dest = join(root, "starting-point", ...rel.split("/"));
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, spec.content);
    chmodSync(dest, spec.executable ? 0o755 : 0o644);
  }
  for (const [rel, spec] of Object.entries(overrides.extraHiddenFiles ?? {})) {
    const dest = join(root, "hidden-tests", ...rel.split("/"));
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, spec.content);
    chmodSync(dest, spec.executable ? 0o755 : 0o644);
  }
  return root;
}

describe("task folder loading and deterministic versioning", () => {
  it("loads a valid task folder and computes a deterministic SHA-256 version hash", async () => {
    const dirA = createMinimalTask(makeTempDir());
    const dirB = createMinimalTask(makeTempDir());

    const taskA = await loadArenaTask(dirA);
    const taskB = await loadArenaTask(dirB);

    expect(taskA.id).toBe("sample-task");
    expect(taskA.version).toMatch(/^[0-9a-f]{64}$/);
    expect(taskA.version).toBe(taskB.version);
    expect(taskA.version).toBe(await hashTaskFolder(dirA));
    expect(taskA.startingPointFiles).toEqual([
      "package.json",
      "src/index.mjs",
      "test/example.test.mjs",
    ]);
    expect(taskA.hiddenTestFiles).toEqual(["test/hidden/check.test.mjs"]);
  });

  it("changes the task version hash on content edits, new files, renames, and executable-bit changes", async () => {
    const dir = createMinimalTask(makeTempDir());
    const original = await hashTaskFolder(dir);

    // Changing content changes hash
    const file = join(dir, "starting-point", "src", "index.mjs");
    writeFileSync(file, "export const add = (a, b) => a + b;\n");
    const afterEdit = await hashTaskFolder(dir);
    expect(afterEdit).not.toBe(original);

    // Toggling executable bit changes hash
    chmodSync(file, 0o755);
    const afterChmod = await hashTaskFolder(dir);
    expect(afterChmod).not.toBe(afterEdit);

    // Changing back restores exact previous hash
    chmodSync(file, 0o644);
    expect(await hashTaskFolder(dir)).toBe(afterEdit);

    // Adding a hidden test file changes hash
    writeFileSync(join(dir, "hidden-tests", "test", "hidden", "extra.test.mjs"), "// extra\n");
    expect(await hashTaskFolder(dir)).not.toBe(afterEdit);
  });

  it("frames path and content unambiguously so boundary shifts cannot collide", async () => {
    const dir1 = makeTempDir();
    const dir2 = makeTempDir();
    writeFileSync(join(dir1, "a"), "bc");
    writeFileSync(join(dir2, "ab"), "c");
    expect(await hashTaskFolder(dir1)).not.toBe(await hashTaskFolder(dir2));

    const dir3 = makeTempDir();
    const dir4 = makeTempDir();
    writeFileSync(join(dir3, "x"), "1:y\0");
    writeFileSync(join(dir4, "x"), "1");
    writeFileSync(join(dir4, "y"), "");
    expect(await hashTaskFolder(dir3)).not.toBe(await hashTaskFolder(dir4));
  });

  it("refuses symlinks, escaping paths, .git inside starting point, unknown manifest fields, and bad tiers", async () => {
    // Symlink inside task folder
    const symDir = createMinimalTask(makeTempDir());
    const outside = makeTempDir();
    writeFileSync(join(outside, "secret.txt"), "nope");
    symlinkSync(join(outside, "secret.txt"), join(symDir, "starting-point", "leak.txt"));
    await expect(loadArenaTask(symDir)).rejects.toThrowError(ArenaTaskError);

    // Symlink as task root
    const realTask = createMinimalTask(makeTempDir());
    const linkRoot = join(makeTempDir(), "linked-task");
    symlinkSync(realTask, linkRoot);
    await expect(loadArenaTask(linkRoot)).rejects.toThrowError(ArenaTaskError);

    // Nested .git inside starting-point
    const gitDir = createMinimalTask(makeTempDir());
    mkdirSync(join(gitDir, "starting-point", ".git"));
    await expect(loadArenaTask(gitDir)).rejects.toThrowError(ArenaTaskError);

    // Unknown field in task.json
    const unknownKeyDir = createMinimalTask(makeTempDir(), {
      manifest: { extra_field: true },
    });
    await expect(loadArenaTask(unknownKeyDir)).rejects.toThrowError(ArenaTaskError);

    // Escaping path in manifest
    const escapeDir = createMinimalTask(makeTempDir(), {
      manifest: { instructions: "../outside.md" },
    });
    await expect(loadArenaTask(escapeDir)).rejects.toThrowError(ArenaTaskError);

    // Invalid tier ("L" not yet in scope)
    const badTierDir = createMinimalTask(makeTempDir(), {
      manifest: { tier: "XL" },
    });
    await expect(loadArenaTask(badTierDir)).rejects.toThrowError(ArenaTaskError);
  });

  it.each([
    ["file on file", "src/index.mjs", "src/index.mjs"],
    ["folder on file", "check", "check/one.mjs"],
    ["folder on file, further down", "check/a", "check/a/b/one.mjs"],
    ["file on folder", "check/one.mjs", "check"],
  ])("refuses hidden files that cannot be copied in: %s", async (_name, starting, hidden) => {
    const dir = createMinimalTask(makeTempDir(), {
      extraStartingFiles: { [starting]: { content: "// seen" } },
      extraHiddenFiles: { [hidden]: { content: "// hidden" } },
    });
    await expect(loadArenaTask(dir)).rejects.toThrowError(`"${hidden}" collides with a path`);
  });

  it("refuses a hidden file in the place of an empty folder, and takes a like name", async () => {
    const dir = createMinimalTask(makeTempDir(), {
      extraHiddenFiles: { "src-check/one.mjs": { content: "// beside src" } },
    });
    await expect(loadArenaTask(dir)).resolves.toMatchObject({ id: "sample-task" });
    mkdirSync(join(dir, "starting-point", "src-check", "one.mjs"), { recursive: true });
    await expect(loadArenaTask(dir)).rejects.toThrowError("collides with a path");
  });

  it("loadArenaTasks enforces folder-name matching and rejects symlinks", async () => {
    const root = makeTempDir();
    createMinimalTask(join(root, "sample-task"));
    const loaded = await loadArenaTasks(root);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.id).toBe("sample-task");

    // Folder name mismatch rejected
    const badRoot = makeTempDir();
    createMinimalTask(join(badRoot, "wrong-folder-name"));
    await expect(loadArenaTasks(badRoot)).rejects.toThrowError(ArenaTaskError);
  });
});

describe("createTaskWorkspace and copyHiddenTests", () => {
  it("creates an isolated workspace without hidden tests and with a reproducible initial git commit", async () => {
    const taskDir = createMinimalTask(makeTempDir(), {
      extraStartingFiles: {
        "bin/run.sh": { content: "#!/bin/sh\necho hi\n", executable: true },
      },
    });
    const task = await loadArenaTask(taskDir);

    const ws1 = join(makeTempDir(), "run-1");
    const ws2 = join(makeTempDir(), "run-2");
    const created1 = await createTaskWorkspace(task, ws1);
    const created2 = await createTaskWorkspace(task, ws2);

    // Reproducible commit hash across distinct workspaces
    expect(created1.initialCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(created1.initialCommit).toBe(created2.initialCommit);

    // Fixed git commit identity and date (2025-01-01T00:00:00Z == epoch 1735689600)
    const meta = execFileSync("git", ["show", "-s", "--format=%an|%ae|%at|%cn|%ce|%ct", "HEAD"], {
      cwd: ws1,
      encoding: "utf8",
    }).trim();
    const expectedEpoch = Math.floor(Date.parse(FIXED_GIT_IDENTITY.date) / 1000);
    expect(meta).toBe(
      `${FIXED_GIT_IDENTITY.name}|${FIXED_GIT_IDENTITY.email}|${expectedEpoch}|` +
        `${FIXED_GIT_IDENTITY.name}|${FIXED_GIT_IDENTITY.email}|${expectedEpoch}`,
    );

    // Hidden tests and task metadata are NOT in the workspace
    expect(existsSync(join(ws1, "test", "hidden", "check.test.mjs"))).toBe(false);
    expect(existsSync(join(ws1, "task.json"))).toBe(false);
    expect(existsSync(join(ws1, "instructions.md"))).toBe(false);

    // Executable bit preserved
    expect((lstatSync(join(ws1, "bin", "run.sh")).mode & 0o111) !== 0).toBe(true);
    expect((lstatSync(join(ws1, "src", "index.mjs")).mode & 0o111) !== 0).toBe(false);

    // Isolation: file written in ws1 is invisible to ws2
    writeFileSync(join(ws1, "agent-note.txt"), "private");
    expect(existsSync(join(ws2, "agent-note.txt"))).toBe(false);

    // Refuses non-empty destination or symlink destination
    await expect(createTaskWorkspace(task, ws1)).rejects.toThrowError(ArenaTaskError);
    const symDest = join(makeTempDir(), "sym-ws");
    symlinkSync(makeTempDir(), symDest);
    await expect(createTaskWorkspace(task, symDest)).rejects.toThrowError(ArenaTaskError);
  });

  it("copies hidden tests into a clean workspace and replaces a plain shadowing file safely", async () => {
    const taskDir = createMinimalTask(makeTempDir(), {
      extraHiddenFiles: {
        "test/hidden/helper.sh": { content: "#!/bin/sh\nexit 0\n", executable: true },
      },
    });
    const task = await loadArenaTask(taskDir);
    const ws = join(makeTempDir(), "ws");
    await createTaskWorkspace(task, ws);

    // Agent tries to shadow the hidden test with a plain regular file
    mkdirSync(join(ws, "test", "hidden"), { recursive: true });
    writeFileSync(join(ws, "test", "hidden", "check.test.mjs"), "// fake passing test\n");

    const copied = await copyHiddenTests(task, ws);
    expect(copied.copiedFiles).toEqual(["test/hidden/check.test.mjs", "test/hidden/helper.sh"]);
    expect(readFileSync(join(ws, "test", "hidden", "check.test.mjs"), "utf8")).toContain(
      "assert.equal(add(2, 3), 5)",
    );
    expect((lstatSync(join(ws, "test", "hidden", "helper.sh")).mode & 0o111) !== 0).toBe(true);
  });

  it("defends against hostile workspaces (directory symlink, file symlink, hard link, file-as-dir, dir-as-file)", async () => {
    const taskDir = createMinimalTask(makeTempDir(), {
      extraHiddenFiles: {
        "test/hidden/a.test.mjs": { content: "// a\n" },
        "test/hidden2/b.test.mjs": { content: "// b\n" },
      },
    });
    const task = await loadArenaTask(taskDir);

    // 1. Agent replaces `test` directory with a symlink pointing outside
    const outsideDir = makeTempDir("outside-");
    const wsDirSym = join(makeTempDir(), "ws-dir-sym");
    await createTaskWorkspace(task, wsDirSym);
    rmSync(join(wsDirSym, "test"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(wsDirSym, "test"));
    await expect(copyHiddenTests(task, wsDirSym)).rejects.toThrowError(ArenaTaskError);
    expect(existsSync(join(outsideDir, "hidden"))).toBe(false);

    // 2. Agent plants a symlink at the destination file path
    const victimFile = join(outsideDir, "victim.txt");
    writeFileSync(victimFile, "untouched");
    const wsFileSym = join(makeTempDir(), "ws-file-sym");
    await createTaskWorkspace(task, wsFileSym);
    mkdirSync(join(wsFileSym, "test", "hidden"), { recursive: true });
    symlinkSync(victimFile, join(wsFileSym, "test", "hidden", "check.test.mjs"));
    await expect(copyHiddenTests(task, wsFileSym)).rejects.toThrowError(ArenaTaskError);
    expect(readFileSync(victimFile, "utf8")).toBe("untouched");
    // Pre-check prevented partial copy of sibling files
    expect(existsSync(join(wsFileSym, "test", "hidden", "a.test.mjs"))).toBe(false);

    // 3. Agent plants a hard link at the destination file path
    const hardlinkVictim = join(outsideDir, "hardlink-victim.txt");
    writeFileSync(hardlinkVictim, "original-bytes");
    const wsHardlink = join(makeTempDir(), "ws-hardlink");
    await createTaskWorkspace(task, wsHardlink);
    mkdirSync(join(wsHardlink, "test", "hidden"), { recursive: true });
    linkSync(hardlinkVictim, join(wsHardlink, "test", "hidden", "check.test.mjs"));
    await expect(copyHiddenTests(task, wsHardlink)).rejects.toThrowError(ArenaTaskError);
    expect(readFileSync(hardlinkVictim, "utf8")).toBe("original-bytes");

    // 4. Agent replaces an intermediate directory with a regular file
    const wsFileAsDir = join(makeTempDir(), "ws-file-as-dir");
    await createTaskWorkspace(task, wsFileAsDir);
    rmSync(join(wsFileAsDir, "test"), { recursive: true, force: true });
    writeFileSync(join(wsFileAsDir, "test"), "not a dir");
    await expect(copyHiddenTests(task, wsFileAsDir)).rejects.toThrowError(ArenaTaskError);

    // 5. Agent plants a directory where a hidden test file goes
    const wsDirAsFile = join(makeTempDir(), "ws-dir-as-file");
    await createTaskWorkspace(task, wsDirAsFile);
    mkdirSync(join(wsDirAsFile, "test", "hidden", "check.test.mjs"), { recursive: true });
    await expect(copyHiddenTests(task, wsDirAsFile)).rejects.toThrowError(ArenaTaskError);

    // 6. Workspace root itself is a symlink
    const wsReal = join(makeTempDir(), "ws-real");
    await createTaskWorkspace(task, wsReal);
    const wsRootSym = join(makeTempDir(), "ws-root-sym");
    symlinkSync(wsReal, wsRootSym);
    await expect(copyHiddenTests(task, wsRootSym)).rejects.toThrowError(ArenaTaskError);
  });
});
