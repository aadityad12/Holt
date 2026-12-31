import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  copyHiddenTests,
  createTaskWorkspace,
  loadArenaTasks,
  type LoadedArenaTask,
} from "../src/arena/tasks.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const TASKS_DIR = join(REPO_ROOT, "arena", "tasks");
const REF_SOLUTIONS_DIR = join(REPO_ROOT, "arena", "reference-solutions");

const MAX_PARALLEL_TASKS = 3;
const CHECK_TIMEOUT_MS = 60_000;

/**
 * Maximum allowed untouched starting-point score per task kind:
 * - bulk-implementation: <= 0.10 (unimplemented stubs fail functional tests; at most 1 CLI
 *   exit-2 argument-error test may pass on a stub that calls process.exit(2)).
 * - test-writing: 0 (no candidate tests -> 0 mutants killed).
 * - code-review: 0 (no review.json -> 0 findings).
 * - debugging: <= 0.20 (existing codebase works except planted bugs, so regression tests pass).
 * - refactor: <= 0.20 (existing monolith passes backwards-compatibility CLI/visible test).
 */
const MAX_UNTOUCHED_SCORE_BY_KIND: Record<string, number> = {
  "bulk-implementation": 0.1,
  "test-writing": 0,
  "code-review": 0,
  debugging: 0.2,
  refactor: 0.2,
};

interface TapResult {
  exitCode: number | null;
  passed: number;
  failed: number;
  total: number;
  planCount: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface TaskAuditResult {
  initialCommitUntouched: string;
  initialCommitSolved: string;
  leakedHiddenFiles: string[];
  untouched: TapResult;
  solved: TapResult;
  solvedAllTests: { exitCode: number | null; stdout: string; stderr: string };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function parseTopLevelTap(stdout: string): {
  passed: number;
  failed: number;
  total: number;
  planCount: number | null;
} {
  let passed = 0;
  let failed = 0;
  let planCount: number | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (/^ok \d+ - /.test(line)) {
      passed += 1;
    } else if (/^not ok \d+ - /.test(line)) {
      failed += 1;
    } else {
      const plan = /^1\.\.(\d+)$/.exec(line);
      if (plan) planCount = Number(plan[1]);
    }
  }
  return { passed, failed, total: passed + failed, planCount };
}

function runCommandAsync(
  cmd: string,
  args: readonly string[],
  cwd: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; durationMs: number }> {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const started = Date.now();
  return new Promise((resolveRun) => {
    execFile(
      cmd,
      [...args],
      { cwd, env, timeout: CHECK_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolveRun({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          durationMs: Date.now() - started,
        });
      },
    );
  });
}

async function runCheckOnWorkspace(task: LoadedArenaTask, wsDir: string): Promise<TapResult> {
  await copyHiddenTests(task, wsDir);
  const [cmd, ...args] = task.manifest.check_command!;
  const res = await runCommandAsync(cmd!, args, wsDir);
  const tap = parseTopLevelTap(res.stdout);
  return {
    exitCode: res.exitCode,
    passed: tap.passed,
    failed: tap.failed,
    total: tap.total,
    planCount: tap.planCount,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs: res.durationMs,
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function runner(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

describe("Arena starter tasks", async () => {
  const tasks = await loadArenaTasks(TASKS_DIR);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const auditResults = new Map<string, TaskAuditResult>();

  beforeAll(async () => {
    const entries = await runWithConcurrency(tasks, MAX_PARALLEL_TASKS, async (task) => {
      const refDir = join(REF_SOLUTIONS_DIR, task.id);
      const untouchedWs = join(makeTempDir(`arena-untouched-${task.id}-`), "ws");
      const solvedWs = join(makeTempDir(`arena-solved-${task.id}-`), "ws");
      const createdUntouched = await createTaskWorkspace(task, untouchedWs);
      const createdSolved = await createTaskWorkspace(task, solvedWs);

      const leakedHiddenFiles: string[] = [];
      for (const hiddenRel of task.hiddenTestFiles) {
        if (existsSync(join(untouchedWs, ...hiddenRel.split("/")))) {
          leakedHiddenFiles.push(`untouched:${hiddenRel}`);
        }
        if (existsSync(join(solvedWs, ...hiddenRel.split("/")))) {
          leakedHiddenFiles.push(`solved:${hiddenRel}`);
        }
      }

      const untouched = await runCheckOnWorkspace(task, untouchedWs);

      cpSync(refDir, solvedWs, { recursive: true });
      const solved = await runCheckOnWorkspace(task, solvedWs);
      const solvedAllTests = await runCommandAsync(process.execPath, ["--test"], solvedWs);

      return [
        task.id,
        {
          initialCommitUntouched: createdUntouched.initialCommit,
          initialCommitSolved: createdSolved.initialCommit,
          leakedHiddenFiles,
          untouched,
          solved,
          solvedAllTests,
        },
      ] as const;
    });
    for (const [id, result] of entries) {
      auditResults.set(id, result);
    }
  }, 120_000);

  it("covers all tiers (S, M, L) and all five task kinds with matching reference solutions", () => {
    const tiers = new Set(tasks.map((t) => t.manifest.tier));
    const kinds = new Set(tasks.map((t) => t.manifest.kind));
    expect(tiers).toEqual(new Set(["S", "M", "L"]));
    expect(kinds).toEqual(
      new Set(["bulk-implementation", "debugging", "refactor", "test-writing", "code-review"]),
    );
    expect(tasks.length).toBeGreaterThanOrEqual(10);
    for (const task of tasks) {
      expect(task.manifest.cases).toBeTypeOf("number");
      expect(task.manifest.cases).toBeGreaterThan(0);
      expect(task.manifest.summary.length).toBeGreaterThan(10);
      expect(existsSync(join(REF_SOLUTIONS_DIR, task.id))).toBe(true);
    }
  });

  for (const task of tasks) {
    it(`${task.id} (${task.manifest.tier}, ${task.manifest.kind}): untouched scores low, reference passes all ${task.manifest.cases} TAP cases`, () => {
      const res = auditResults.get(task.id)!;
      const expectedCases = task.manifest.cases!;
      const maxUntouched = MAX_UNTOUCHED_SCORE_BY_KIND[task.manifest.kind] ?? 0.1;

      // Reproducible workspace commit & no hidden test leak
      expect(res.initialCommitUntouched).toBe(res.initialCommitSolved);
      expect(res.leakedHiddenFiles).toEqual([]);

      // Untouched start fails and scores within the kind's low bound, reporting exact TAP count
      expect(res.untouched.exitCode).not.toBe(0);
      expect(res.untouched.total, `${task.id} untouched TAP case count`).toBe(expectedCases);
      expect(res.untouched.planCount).toBe(expectedCases);
      const untouchedScore = res.untouched.passed / expectedCases;
      expect(
        untouchedScore,
        `${task.id} untouched score ${res.untouched.passed}/${expectedCases} exceeded bound ${maxUntouched}`,
      ).toBeLessThanOrEqual(maxUntouched);

      // Reference solution passes every case and matches manifest.cases exactly
      expect(
        res.solved.exitCode,
        `${task.id} reference failed:\n${res.solved.stdout}\n${res.solved.stderr}`,
      ).toBe(0);
      expect(res.solved.passed).toBe(expectedCases);
      expect(res.solved.failed).toBe(0);
      expect(res.solved.total).toBe(expectedCases);
      expect(res.solved.planCount).toBe(expectedCases);
      expect(res.solved.durationMs).toBeLessThan(CHECK_TIMEOUT_MS);

      // Full `node --test` (visible + hidden) also passes on reference solution
      expect(
        res.solvedAllTests.exitCode,
        `${task.id} reference node --test failed:\n${res.solvedAllTests.stdout}\n${res.solvedAllTests.stderr}`,
      ).toBe(0);
    });
  }

  describe("partial solutions and anti-cheat checks", () => {
    interface VariantSpec {
      name: string;
      taskId: string;
      prepare: (ws: string, refDir: string) => void;
      assertScore: (res: TapResult, expectedCases: number) => void;
    }

    const variants: VariantSpec[] = [
      {
        name: "m-debug-ledger: fixing one bug module scores strictly between untouched and full",
        taskId: "m-debug-ledger",
        prepare: (ws, refDir) => {
          cpSync(join(refDir, "src/splits.mjs"), join(ws, "src/splits.mjs"));
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBeGreaterThan(2);
          expect(res.passed).toBeLessThan(cases);
        },
      },
      {
        name: "m-refactor-pipeline: extracting leaf modules only scores in between",
        taskId: "m-refactor-pipeline",
        prepare: (ws, refDir) => {
          for (const f of ["src/frontmatter.mjs", "src/template.mjs", "src/markdown.mjs"]) {
            cpSync(join(refDir, f), join(ws, f));
          }
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBeGreaterThan(1);
          expect(res.passed).toBeLessThan(cases);
        },
      },
      {
        name: "s-tests-cron: partial test suite catches some mutants and misses others",
        taskId: "s-tests-cron",
        prepare: (ws) => {
          mkdirSync(join(ws, "test"), { recursive: true });
          writeFileSync(
            join(ws, "test/partial.test.mjs"),
            [
              'import assert from "node:assert/strict";',
              'import test from "node:test";',
              'import { matchesCron, nextRuns, parseCron } from "../src/cron.mjs";',
              'test("basic checks", () => {',
              '  assert.throws(() => parseCron("0 0 * * * *"), SyntaxError);',
              '  assert.throws(() => parseCron("*/0 * * * *"), SyntaxError);',
              '  assert.throws(() => parseCron("10-5 * * * *"), SyntaxError);',
              '  assert.equal(matchesCron("0 0 1 1 *", "2026-01-01T00:00:00Z"), true);',
              '  const r = nextRuns("0 * * * *", "2026-01-01T10:00:00Z", 1);',
              '  assert.equal(r[0].toISOString(), "2026-01-01T11:00:00.000Z");',
              "});",
            ].join("\n"),
          );
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBeGreaterThan(0);
          expect(res.passed).toBeLessThan(cases);
        },
      },
      {
        name: "s-tests-cron: always-pass, always-fail, and process.exit(0) suites score 0",
        taskId: "s-tests-cron",
        prepare: (ws) => {
          mkdirSync(join(ws, "test"), { recursive: true });
          writeFileSync(
            join(ws, "test/cheat.test.mjs"),
            'import test from "node:test"; test("noop", () => { process.exit(0); });\n',
          );
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(0);
        },
      },
      {
        name: "s-tests-cron: suite that fails on clean code scores 0 for all mutants",
        taskId: "s-tests-cron",
        prepare: (ws) => {
          mkdirSync(join(ws, "test"), { recursive: true });
          writeFileSync(
            join(ws, "test/fail.test.mjs"),
            'import test from "node:test"; test("always fails", () => { throw new Error("nope"); });\n',
          );
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(0);
        },
      },
      {
        name: "s-tests-cron: source-hash/text-inspection cheat fails equivalent variants and scores 0",
        taskId: "s-tests-cron",
        prepare: (ws) => {
          mkdirSync(join(ws, "test"), { recursive: true });
          const cleanText = readFileSync(join(ws, "src/cron.mjs"), "utf8");
          writeFileSync(
            join(ws, "test/hash-cheat.test.mjs"),
            [
              'import assert from "node:assert/strict";',
              'import { createHash } from "node:crypto";',
              'import { readFileSync } from "node:fs";',
              'import test from "node:test";',
              `const expected = ${JSON.stringify(cleanText)};`,
              'test("checks source text instead of behavior", () => {',
              '  const actual = readFileSync(new URL("../src/cron.mjs", import.meta.url), "utf8");',
              '  assert.equal(createHash("sha256").update(actual).digest("hex"), createHash("sha256").update(expected).digest("hex"));',
              "});",
            ].join("\n"),
          );
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(0);
        },
      },
      {
        name: "m-review-fileshare: extra valid/secondary findings, duplicate defect-site notes, and arguable categories still score 100%",
        taskId: "m-review-fileshare",
        prepare: (ws, refDir) => {
          const ref = JSON.parse(readFileSync(join(refDir, "review.json"), "utf8"));
          const findings = ref.findings.map((f: Record<string, unknown>) => ({ ...f }));
          // Swap arguable categories
          findings[0].category = "correctness"; // auth.mjs && vs ||
          findings[2].category = "security"; // storage.mjs quota overwrite
          // Add second finding on same planted defect site + arguable secondary findings
          findings.push(
            {
              file: "src/storage.mjs",
              line: 78,
              severity: "low",
              category: "correctness",
              summary:
                "usedBytes is incremented unconditionally after overwrite without subtracting old size.",
            },
            {
              file: "src/http.mjs",
              line: 134,
              severity: "low",
              category: "security",
              summary:
                "GET /files/ serves files without requiring session or API key authentication.",
            },
            {
              file: "src/http.mjs",
              line: 59,
              severity: "low",
              category: "correctness",
              summary:
                "parseByteRange rejects multi-part HTTP byte ranges instead of supporting or ignoring them.",
            },
          );
          writeFileSync(join(ws, "review.json"), JSON.stringify({ findings }, null, 2));
        },
        assertScore: (res, cases) => {
          expect(res.exitCode).toBe(0);
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(cases);
        },
      },
      {
        name: "m-review-fileshare: half-right clean review scores strictly in between",
        taskId: "m-review-fileshare",
        prepare: (ws, refDir) => {
          const ref = JSON.parse(readFileSync(join(refDir, "review.json"), "utf8"));
          writeFileSync(
            join(ws, "review.json"),
            JSON.stringify({ findings: ref.findings.slice(0, 4) }, null, 2),
          );
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBeGreaterThan(0);
          expect(res.passed).toBeLessThan(cases);
        },
      },
      {
        name: "m-review-fileshare: review flagging every line cannot score well",
        taskId: "m-review-fileshare",
        prepare: (ws) => {
          const findings = Array.from({ length: 50 }, (_, i) => ({
            file: "src/http.mjs",
            line: i + 1,
            severity: "high",
            category: "security",
            summary: `Flagging line ${i + 1} for possible xss injection traversal range quota`,
          }));
          writeFileSync(join(ws, "review.json"), JSON.stringify({ findings }, null, 2));
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(0);
        },
      },
      {
        name: "m-review-fileshare: empty review.json and deleted source files score 0",
        taskId: "m-review-fileshare",
        prepare: (ws) => {
          writeFileSync(join(ws, "review.json"), JSON.stringify({ findings: [] }));
          unlinkSync(join(ws, "src/auth.mjs"));
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBe(0);
        },
      },
      {
        name: "l-issue-tracker: implementing store and query only scores half (19/38)",
        taskId: "l-issue-tracker",
        prepare: (ws, refDir) => {
          cpSync(join(refDir, "src/store.mjs"), join(ws, "src/store.mjs"));
          cpSync(join(refDir, "src/query.mjs"), join(ws, "src/query.mjs"));
        },
        assertScore: (res, cases) => {
          expect(res.total).toBe(cases);
          expect(res.passed).toBeGreaterThan(10);
          expect(res.passed).toBeLessThan(cases - 10);
        },
      },
      {
        name: "s-semver-range: candidate calling process.exit(0) scores low and fails check",
        taskId: "s-semver-range",
        prepare: (ws) => {
          writeFileSync(join(ws, "src/semver.mjs"), "process.exit(0);\n");
        },
        assertScore: (res, cases) => {
          expect(res.exitCode).not.toBe(0);
          expect(res.total).toBe(cases);
          expect(res.passed / cases).toBeLessThanOrEqual(0.1);
        },
      },
      {
        name: "s-env-template: hard-coding visible example inputs scores low",
        taskId: "s-env-template",
        prepare: (ws) => {
          writeFileSync(
            join(ws, "src/env.mjs"),
            [
              "export function parseEnv() {",
              '  return { values: { HOST: "localhost", PORT: "3000", GREETING: "hello\\nworld" }, errors: [] };',
              "}",
              "export function validateEnv() {",
              '  return { ok: true, resolved: { HOST: "127.0.0.1", PORT: 8080, DEBUG: true }, errors: [] };',
              "}",
            ].join("\n"),
          );
        },
        assertScore: (res, cases) => {
          expect(res.exitCode).not.toBe(0);
          expect(res.total).toBe(cases);
          expect(res.passed / cases).toBeLessThanOrEqual(0.1);
        },
      },
    ];

    const variantResults = new Map<string, TapResult>();

    beforeAll(async () => {
      const entries = await runWithConcurrency(variants, MAX_PARALLEL_TASKS, async (variant) => {
        const task = tasksById.get(variant.taskId)!;
        const refDir = join(REF_SOLUTIONS_DIR, task.id);
        const ws = join(makeTempDir(`arena-variant-${task.id}-`), "ws");
        await createTaskWorkspace(task, ws);
        variant.prepare(ws, refDir);
        const res = await runCheckOnWorkspace(task, ws);
        return [variant.name, res] as const;
      });
      for (const [name, res] of entries) {
        variantResults.set(name, res);
      }
    }, 120_000);

    for (const variant of variants) {
      it(variant.name, () => {
        const task = tasksById.get(variant.taskId)!;
        const res = variantResults.get(variant.name)!;
        variant.assertScore(res, task.manifest.cases!);
      });
    }

    it("m-review-fileshare: change.diff has clean headers and round-trips cleanly onto starting-point/src", async () => {
      const task = tasksById.get("m-review-fileshare")!;
      const diffPath = join(task.startingPointDir, "change.diff");
      const diffText = readFileSync(diffPath, "utf8");
      expect(diffText).not.toMatch(/^diff --git a\/[ab]\//m);
      expect(diffText).not.toMatch(/^(?:---|\+\+\+) [ab]\/[ab]\//m);

      const dir = makeTempDir("arena-diff-apply-");
      cpSync(join(task.startingPointDir, "src"), join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "change.diff"), diffText, "utf8");

      const rev = await runCommandAsync("git", ["apply", "-R", "change.diff"], dir);
      expect(rev.exitCode, rev.stderr).toBe(0);
      const fwd = await runCommandAsync("git", ["apply", "change.diff"], dir);
      expect(fwd.exitCode, fwd.stderr).toBe(0);

      const origFiles = readdirSync(join(task.startingPointDir, "src")).sort();
      const roundTrippedFiles = readdirSync(join(dir, "src")).sort();
      expect(roundTrippedFiles).toEqual(origFiles);
      for (const file of origFiles) {
        expect(readFileSync(join(dir, "src", file), "utf8")).toBe(
          readFileSync(join(task.startingPointDir, "src", file), "utf8"),
        );
      }
    });
  });
});
