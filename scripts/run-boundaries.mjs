/**
 * `pnpm test:boundaries`: every boundary group in turn, one line for each.
 * A group that fails has its output printed, and the run exits 1 once all of
 * them have been tried.
 *
 * The oss-scout checkout is required: `OSS_SCOUT_DIR`, or the folder beside
 * this one, or `~/oss-scout`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = join(root, "server");
const web = join(root, "web");
const reports = mkdtempSync(join(tmpdir(), "holt-boundaries-"));
const env = { ...process.env, REQUIRE_OSS_SCOUT: "1", FORCE_COLOR: "0" };

function run(command, args, cwd = root, extra = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`;
  return { ok: result.status === 0, output };
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

let report = 0;

/** A Vitest run of the server, and how many tests it ran. */
function vitest(config, files = [], more = []) {
  const json = join(reports, `vitest-${(report += 1)}.json`);
  const result = run(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config",
      config,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${json}`,
      ...more,
      ...files,
    ],
    server,
  );
  const tests = readJson(json)?.numPassedTests ?? 0;
  return { ...result, ok: result.ok && tests > 0, tests };
}

const boundary = (...files) =>
  vitest(
    "vitest.boundaries.config.ts",
    files.map((file) => `tests/boundaries/${file}`),
  );

/** Lines covered in each gated folder, from the summary the coverage run writes. */
function coverage() {
  // In the run's own folder, so runs side by side never share a report and
  // the working tree is left as it was.
  const directory = join(reports, "coverage");
  const result = vitest(
    "vitest.coverage.config.ts",
    [],
    [`--coverage.reportsDirectory=${directory}`],
  );
  const summary = readJson(join(directory, "coverage-summary.json"));
  if (summary === undefined) return { ...result, ok: false };
  const shown = ["src/auth", "src/dispatch", "src/sessions", "src/credentials.ts"].map((gated) => {
    let covered = 0;
    let total = 0;
    for (const [file, data] of Object.entries(summary)) {
      const path = relative(server, file);
      if (path === gated || path.startsWith(`${gated}/`)) {
        covered += data.lines.covered;
        total += data.lines.total;
      }
    }
    const percent = total === 0 ? 0 : (100 * covered) / total;
    return { text: `${gated} ${percent.toFixed(2)}%`, ok: percent >= 85 };
  });
  return {
    ...result,
    ok: result.ok && shown.every((folder) => folder.ok),
    note: `lines: ${shown.map((folder) => folder.text).join(", ")} (at least 85%)`,
  };
}

function secrets() {
  const session = boundary("secrets.test.ts");
  const repository = vitest("vitest.config.ts", ["tests/no-secrets.test.ts"]);
  return {
    ok: session.ok && repository.ok,
    output: session.output + repository.output,
    tests: session.tests + repository.tests,
  };
}

function smoke() {
  const json = join(reports, "playwright.json");
  const result = run("pnpm", ["exec", "playwright", "test", "--reporter=line,json"], web, {
    PLAYWRIGHT_JSON_OUTPUT_NAME: json,
  });
  const tests = readJson(json)?.stats?.expected ?? 0;
  return { ...result, ok: result.ok && tests > 0, tests };
}

function links() {
  const document = run("bash", ["scripts/check-threat-model-links.sh"]);
  const checker = run("node", [
    "--test",
    "--test-reporter=tap",
    "scripts/tests/check-threat-model-links.test.mjs",
  ]);
  return {
    ok: document.ok && checker.ok,
    output: document.output + checker.output,
    tests: Number(/^# pass (\d+)$/m.exec(checker.output)?.[1] ?? 0),
  };
}

const GROUPS = [
  ["allowlist", () => boundary("allowlist.test.ts")],
  ["auth", () => boundary("auth.test.ts")],
  ["modes", () => boundary("modes.test.ts")],
  ["fake PTY", () => boundary("pty.test.ts")],
  ["guard", () => boundary("guard.test.ts", "guard-note-parity.test.ts")],
  ["secrets", secrets],
  ["web smoke", smoke],
  ["coverage gate", coverage],
  ["threat model links", links],
];

const started = Date.now();
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;
let failed = 0;
try {
  // The tests run the built shared package, and the browser the built app.
  const build = run("pnpm", ["-r", "build"]);
  if (!build.ok) {
    console.log(build.output);
    console.log("[FAIL] build");
    process.exitCode = 1;
  } else {
    for (const [name, group] of GROUPS) {
      const from = Date.now();
      const result = group();
      if (!result.ok) {
        failed += 1;
        console.log(result.output);
      }
      const note = result.note === undefined ? "" : ` ${result.note}`;
      console.log(
        `[${result.ok ? "PASS" : "FAIL"}] ${name} (${result.tests} tests, ${seconds(from)})${note}`,
      );
    }
    console.log(
      `${failed === 0 ? "All boundary groups passed" : `${failed} boundary group(s) FAILED`} in ${seconds(started)}.`,
    );
    process.exitCode = failed === 0 ? 0 : 1;
  }
} finally {
  rmSync(reports, { recursive: true, force: true });
}
