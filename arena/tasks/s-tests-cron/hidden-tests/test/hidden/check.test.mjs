import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMutant, CLEAN_CRON_SHA256, EQUIVALENT_VARIANTS, MUTANTS } from "./mutants.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MAX_CONCURRENCY = 4;
const RUN_TIMEOUT_MS = 5000;

let tempRoot = null;
let cleanError = null;
const mutantResults = new Map();

function discoverCandidateTests(testDir) {
  if (!existsSync(testDir)) return [];
  const found = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(testDir, full).replaceAll("\\", "/");
      if (rel === "hidden" || rel.startsWith("hidden/")) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(?:test|spec)\.(?:mjs|js)$/.test(entry.name)) {
        found.push(join("test", rel));
      }
    }
  }
  walk(testDir);
  return found.sort();
}

function copyCandidateTestTree(srcTestDir, destTestDir) {
  mkdirSync(destTestDir, { recursive: true });
  for (const entry of readdirSync(srcTestDir, { withFileTypes: true })) {
    if (entry.name === "hidden") continue;
    cpSync(join(srcTestDir, entry.name), join(destTestDir, entry.name), { recursive: true });
  }
}

function stageRunDir(baseDir, cronSource) {
  mkdirSync(join(baseDir, "src"), { recursive: true });
  writeFileSync(
    join(baseDir, "package.json"),
    JSON.stringify({ name: "cron-eval", type: "module" }),
  );
  writeFileSync(join(baseDir, "src", "cron.mjs"), cronSource, "utf8");
  copyCandidateTestTree(join(ROOT, "test"), join(baseDir, "test"));
}

function parseTapSummary(stdout) {
  let tests = 0;
  let pass = 0;
  let fail = 0;
  let cancelled = 0;
  for (const line of stdout.split(/\r?\n/)) {
    let m;
    if ((m = /^# tests (\d+)$/.exec(line))) tests = Number(m[1]);
    else if ((m = /^# pass (\d+)$/.exec(line))) pass = Number(m[1]);
    else if ((m = /^# fail (\d+)$/.exec(line))) fail = Number(m[1]);
    else if ((m = /^# cancelled (\d+)$/.exec(line))) cancelled = Number(m[1]);
  }
  return { tests, pass, fail, cancelled };
}

function runSuite(cwd, testFiles) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      ["--test", "--test-reporter=tap", ...testFiles],
      { cwd, env, timeout: RUN_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        const timedOut = Boolean(error && error.killed);
        resolveRun({
          exitCode,
          timedOut,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          tap: parseTapSummary(stdout ?? ""),
        });
      },
    );
  });
}

before(async () => {
  const cronPath = join(ROOT, "src", "cron.mjs");
  if (!existsSync(cronPath)) {
    cleanError = "src/cron.mjs is missing";
    return;
  }
  const cleanSource = readFileSync(cronPath, "utf8");
  const digest = createHash("sha256").update(cleanSource, "utf8").digest("hex");
  if (digest !== CLEAN_CRON_SHA256) {
    cleanError = "src/cron.mjs was modified (must stay untouched)";
    return;
  }

  const testFiles = discoverCandidateTests(join(ROOT, "test"));
  if (testFiles.length === 0) {
    cleanError = "no candidate test files (*.test.mjs) found under test/";
    return;
  }

  tempRoot = mkdtempSync(join(tmpdir(), "arena-cron-mutants-"));

  // Run against clean implementation AND behaviorally equivalent source variants
  const cleanTargets = [
    { id: "clean", source: cleanSource },
    ...EQUIVALENT_VARIANTS.map((variant) => ({
      id: `variant-${variant.id}`,
      source: variant.transform(cleanSource),
    })),
  ];

  const cleanRuns = await Promise.all(
    cleanTargets.map(async (target) => {
      const dir = join(tempRoot, target.id);
      stageRunDir(dir, target.source);
      const res = await runSuite(dir, testFiles);
      return { id: target.id, res };
    }),
  );

  for (const { id, res } of cleanRuns) {
    if (
      res.exitCode !== 0 ||
      res.timedOut ||
      res.tap.fail > 0 ||
      res.tap.cancelled > 0 ||
      res.tap.pass < 1
    ) {
      cleanError = `candidate test suite did not pass on ${id} src/cron.mjs (exit=${res.exitCode}, pass=${res.tap.pass}, fail=${res.tap.fail})`;
      return;
    }
  }

  // Run all mutants with bounded concurrency
  let cursor = 0;
  async function worker() {
    while (cursor < MUTANTS.length) {
      const mutant = MUTANTS[cursor++];
      const mutDir = join(tempRoot, `m-${mutant.id}`);
      const mutated = applyMutant(cleanSource, mutant);
      stageRunDir(mutDir, mutated);
      const res = await runSuite(mutDir, testFiles);
      const killed = res.exitCode !== 0 || res.tap.fail > 0;
      mutantResults.set(mutant.id, { killed, exitCode: res.exitCode, fail: res.tap.fail });
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, MUTANTS.length) }, worker));
});

after(() => {
  if (tempRoot !== null) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

for (const mutant of MUTANTS) {
  test(`catches mutant: ${mutant.id} (${mutant.description})`, () => {
    assert.equal(cleanError, null, cleanError ?? undefined);
    const result = mutantResults.get(mutant.id);
    assert.ok(result, `missing result for mutant ${mutant.id}`);
    assert.equal(
      result.killed,
      true,
      `candidate test suite passed on mutant "${mutant.id}" (${mutant.description})`,
    );
  });
}
