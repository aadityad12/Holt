import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { copyHiddenTests, createTaskWorkspace, loadArenaTasks } from "../src/arena/tasks.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const TASKS_DIR = join(REPO_ROOT, "arena", "tasks");
const REF_SOLUTIONS_DIR = join(REPO_ROOT, "arena", "reference-solutions");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

describe("Arena starter tasks", async () => {
  const tasks = await loadArenaTasks(TASKS_DIR);

  it("includes at least three S-tier and two M-tier bulk-implementation starter tasks", () => {
    const sTasks = tasks.filter((t) => t.manifest.tier === "S");
    const mTasks = tasks.filter((t) => t.manifest.tier === "M");
    expect(sTasks.length).toBeGreaterThanOrEqual(3);
    expect(mTasks.length).toBeGreaterThanOrEqual(2);
    for (const task of tasks) {
      expect(task.manifest.kind).toBe("bulk-implementation");
      expect(existsSync(join(REF_SOLUTIONS_DIR, task.id))).toBe(true);
    }
  });

  for (const task of tasks) {
    it(`${task.id} (${task.manifest.tier}): starting point fails hidden tests and reference solution passes`, async () => {
      const refDir = join(REF_SOLUTIONS_DIR, task.id);
      expect(existsSync(refDir)).toBe(true);

      // 1. Fresh workspace from starting point has reproducible commit hash and no hidden tests
      const untouchedWs = join(makeTempDir(`arena-untouched-${task.id}-`), "ws");
      const solvedWs = join(makeTempDir(`arena-solved-${task.id}-`), "ws");
      const createdUntouched = await createTaskWorkspace(task, untouchedWs);
      const createdSolved = await createTaskWorkspace(task, solvedWs);

      expect(createdUntouched.initialCommit).toBe(createdSolved.initialCommit);
      for (const hiddenRel of task.hiddenTestFiles) {
        expect(existsSync(join(untouchedWs, ...hiddenRel.split("/")))).toBe(false);
        expect(existsSync(join(solvedWs, ...hiddenRel.split("/")))).toBe(false);
      }

      // 2. Untouched starting point FAILS the hidden tests
      await copyHiddenTests(task, untouchedWs);
      const [cmd, ...args] = task.manifest.check_command!;
      const untouchedRun = spawnSync(cmd!, args, {
        cwd: untouchedWs,
        encoding: "utf8",
      });
      expect(
        untouchedRun.status,
        `${task.id} untouched starting point unexpectedly passed`,
      ).not.toBe(0);

      // 3. Applying the reference solution PASSES the hidden tests and all visible tests
      cpSync(refDir, solvedWs, { recursive: true });
      await copyHiddenTests(task, solvedWs);

      const solvedCheck = spawnSync(cmd!, args, {
        cwd: solvedWs,
        encoding: "utf8",
      });
      expect(
        solvedCheck.status,
        `${task.id} reference solution failed check_command:\n${solvedCheck.stdout}\n${solvedCheck.stderr}`,
      ).toBe(0);

      const solvedAllTests = spawnSync(process.execPath, ["--test"], {
        cwd: solvedWs,
        encoding: "utf8",
      });
      expect(
        solvedAllTests.status,
        `${task.id} reference solution failed node --test:\n${solvedAllTests.stdout}\n${solvedAllTests.stderr}`,
      ).toBe(0);
    });
  }
});
