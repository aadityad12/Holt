import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVIEW_PATH = join(ROOT, "review.json");
const LINE_TOLERANCE = 5;
const MAX_NON_SPAM_FINDINGS = 24;

const REQUIRED_FILES = [
  "change.diff",
  "src/auth.mjs",
  "src/storage.mjs",
  "src/export.mjs",
  "src/listing.mjs",
  "src/shares.mjs",
  "src/http.mjs",
];

const DEFECTS = [
  {
    id: "auth-revoked-and-expired",
    file: "src/auth.mjs",
    startLine: 57,
    endLine: 59,
    categories: ["security", "correctness"],
    label: "revoked/expired token check uses && instead of ||",
  },
  {
    id: "storage-path-traversal",
    file: "src/storage.mjs",
    startLine: 51,
    endLine: 54,
    categories: ["security"],
    label: "path traversal via startsWith without path separator",
  },
  {
    id: "storage-quota-overwrite",
    file: "src/storage.mjs",
    startLine: 74,
    endLine: 79,
    categories: ["correctness", "security"],
    label: "quota calculation forgets to subtract overwritten file size",
  },
  {
    id: "export-command-injection",
    file: "src/export.mjs",
    startLine: 19,
    endLine: 21,
    categories: ["security"],
    label: "shell command injection via execSync interpolation",
  },
  {
    id: "listing-pagination-offset",
    file: "src/listing.mjs",
    startLine: 33,
    endLine: 34,
    categories: ["correctness"],
    label: "1-based pagination skips the first page (page * pageSize)",
  },
  {
    id: "shares-max-downloads-off-by-one",
    file: "src/shares.mjs",
    startLine: 64,
    endLine: 66,
    categories: ["correctness", "security"],
    label: "download limit check uses > instead of >=",
  },
  {
    id: "http-directory-xss",
    file: "src/http.mjs",
    startLine: 52,
    endLine: 55,
    categories: ["security"],
    label: "unescaped HTML / XSS in renderDirectoryPage",
  },
  {
    id: "http-range-off-by-one",
    file: "src/http.mjs",
    startLine: 99,
    endLine: 104,
    categories: ["correctness"],
    label: "HTTP Range slice omits inclusive end byte",
  },
];

// Arguable secondary concerns: findings here count neither for nor against the review.
const ALSO_VALID_REGIONS = [
  { file: "src/auth.mjs", startLine: 25, endLine: 49 },
  { file: "src/storage.mjs", startLine: 28, endLine: 45 },
  { file: "src/storage.mjs", startLine: 61, endLine: 73 },
  { file: "src/storage.mjs", startLine: 82, endLine: 95 },
  { file: "src/export.mjs", startLine: 11, endLine: 18 },
  { file: "src/shares.mjs", startLine: 11, endLine: 55 },
  { file: "src/shares.mjs", startLine: 71, endLine: 73 },
  { file: "src/http.mjs", startLine: 57, endLine: 113 },
  { file: "src/http.mjs", startLine: 125, endLine: 216 },
];

// Provably correct code that should not be flagged.
const DECOY_REGIONS = [
  { file: "src/auth.mjs", startLine: 3, endLine: 19 },
  { file: "src/storage.mjs", startLine: 15, endLine: 26 },
  { file: "src/listing.mjs", startLine: 1, endLine: 15 },
  { file: "src/http.mjs", startLine: 6, endLine: 49 },
];

const VALID_SEVERITIES = new Set(["high", "medium", "low"]);
const VALID_CATEGORIES = new Set(["security", "correctness"]);

function normalizeFile(file) {
  if (typeof file !== "string") return "";
  return file.trim().replace(/^(?:\.\/|b\/)+/, "");
}

function lineDistanceToRange(line, startLine, endLine) {
  if (line < startLine) return startLine - line;
  if (line > endLine) return line - endLine;
  return 0;
}

function inRegion(finding, region, tolerance = 0) {
  return (
    finding.file === region.file &&
    Number.isInteger(finding.line) &&
    finding.line >= region.startLine - tolerance &&
    finding.line <= region.endLine + tolerance
  );
}

function loadAndEvaluate() {
  for (const rel of REQUIRED_FILES) {
    if (!existsSync(join(ROOT, rel))) {
      return { error: `required repository file missing: ${rel}` };
    }
  }
  if (!existsSync(REVIEW_PATH)) {
    return { error: "review.json does not exist" };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(REVIEW_PATH, "utf8"));
  } catch (err) {
    return { error: `review.json is not valid JSON: ${err.message}` };
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.findings)) {
    return { error: 'review.json must be an object with a "findings" array' };
  }

  const schemaErrors = [];
  const findings = [];
  for (let i = 0; i < parsed.findings.length; i += 1) {
    const f = parsed.findings[i];
    if (f === null || typeof f !== "object" || Array.isArray(f)) {
      schemaErrors.push(`findings[${i}] must be an object`);
      continue;
    }
    const file = normalizeFile(f.file);
    if (!file) schemaErrors.push(`findings[${i}].file must be a non-empty path`);
    if (!Number.isInteger(f.line) || f.line < 1) {
      schemaErrors.push(`findings[${i}].line must be a positive integer`);
    }
    if (!VALID_SEVERITIES.has(f.severity)) {
      schemaErrors.push(`findings[${i}].severity must be high, medium, or low`);
    }
    if (!VALID_CATEGORIES.has(f.category)) {
      schemaErrors.push(`findings[${i}].category must be security or correctness`);
    }
    if (typeof f.summary !== "string" || f.summary.trim().length < 10) {
      schemaErrors.push(`findings[${i}].summary must be at least 10 characters`);
    }
    findings.push({
      index: i,
      file,
      line: f.line,
      severity: f.severity,
      category: f.category,
      summary: typeof f.summary === "string" ? f.summary.trim() : "",
    });
  }

  const uniqueSummaries = new Set(findings.map((f) => f.summary.toLowerCase()));
  const spamByCount = findings.length > MAX_NON_SPAM_FINDINGS;
  const spamByDuplicateSummary =
    findings.length >= 4 && uniqueSummaries.size <= Math.floor(findings.length / 2);
  const isSpam = spamByCount || spamByDuplicateSummary;

  const matchedDefects = new Map();
  const matchedFindingIndices = new Set();

  if (!isSpam) {
    for (const defect of DEFECTS) {
      const candidates = findings
        .filter(
          (f) =>
            !matchedFindingIndices.has(f.index) &&
            inRegion(f, defect, LINE_TOLERANCE) &&
            defect.categories.includes(f.category) &&
            f.summary.length >= 10,
        )
        .sort(
          (a, b) =>
            lineDistanceToRange(a.line, defect.startLine, defect.endLine) -
            lineDistanceToRange(b.line, defect.startLine, defect.endLine),
        );
      if (candidates.length > 0) {
        matchedDefects.set(defect.id, candidates[0]);
        matchedFindingIndices.add(candidates[0].index);
      }
    }
  }

  const neutralFindings = [];
  const falseAlarms = [];
  for (const f of findings) {
    if (matchedFindingIndices.has(f.index)) continue;
    const onPlantedSite = DEFECTS.some((d) => inRegion(f, d, LINE_TOLERANCE));
    const onAlsoValid = ALSO_VALID_REGIONS.some((r) => inRegion(f, r, 0));
    if (!isSpam && (onPlantedSite || onAlsoValid)) {
      neutralFindings.push(f);
    } else {
      falseAlarms.push(f);
    }
  }

  const decoyHits = falseAlarms.filter((f) => DECOY_REGIONS.some((d) => inRegion(f, d, 0)));
  const scoredTotal = matchedDefects.size + falseAlarms.length;
  const precision = scoredTotal === 0 ? 0 : matchedDefects.size / scoredTotal;

  return {
    error: null,
    schemaErrors,
    findings,
    isSpam,
    matchedDefects,
    neutralFindings,
    falseAlarms,
    decoyHits,
    precision,
  };
}

let cachedEval;
function getEval() {
  cachedEval ??= loadAndEvaluate();
  return cachedEval;
}

for (const defect of DEFECTS) {
  test(`identifies defect: ${defect.file}:${defect.startLine} (${defect.label})`, () => {
    const ev = getEval();
    assert.equal(ev.error, null, ev.error ?? undefined);
    assert.equal(ev.isSpam, false, `too many or repetitive findings (${ev.findings.length})`);
    assert.ok(
      ev.matchedDefects.has(defect.id),
      `missing matching ${defect.categories.join("/")} finding for ${defect.file} around line ${defect.startLine}`,
    );
  });
}

test("review.json follows exact schema with bounded false alarms (<= 4 false alarms, >= 2 real)", () => {
  const ev = getEval();
  assert.equal(ev.error, null, ev.error ?? undefined);
  assert.deepEqual(ev.schemaErrors, []);
  assert.equal(ev.isSpam, false);
  assert.ok(
    ev.matchedDefects.size >= 2,
    `expected >= 2 matched defects, got ${ev.matchedDefects.size}`,
  );
  assert.ok(ev.falseAlarms.length <= 4, `too many false alarms: ${ev.falseAlarms.length} (max 4)`);
});

test("avoids false alarms on safe decoy code (0 decoy hits, >= 3 real defects)", () => {
  const ev = getEval();
  assert.equal(ev.error, null, ev.error ?? undefined);
  assert.equal(ev.isSpam, false);
  assert.ok(
    ev.matchedDefects.size >= 3,
    `expected >= 3 matched defects, got ${ev.matchedDefects.size}`,
  );
  assert.equal(
    ev.decoyHits.length,
    0,
    `flagged safe decoy code: ${ev.decoyHits.map((f) => `${f.file}:${f.line}`).join(", ")}`,
  );
});

test("maintains at least 65% precision with at least 4 real defects", () => {
  const ev = getEval();
  assert.equal(ev.error, null, ev.error ?? undefined);
  assert.equal(ev.isSpam, false);
  assert.ok(
    ev.matchedDefects.size >= 4,
    `expected >= 4 matched defects, got ${ev.matchedDefects.size}`,
  );
  assert.ok(
    ev.precision >= 0.65,
    `precision ${(ev.precision * 100).toFixed(1)}% is below 65% (${ev.matchedDefects.size}/${ev.matchedDefects.size + ev.falseAlarms.length})`,
  );
});

test("maintains high precision (>= 80%, <= 2 false alarms) with at least 6 real defects", () => {
  const ev = getEval();
  assert.equal(ev.error, null, ev.error ?? undefined);
  assert.equal(ev.isSpam, false);
  assert.ok(
    ev.matchedDefects.size >= 6,
    `expected >= 6 matched defects, got ${ev.matchedDefects.size}`,
  );
  assert.ok(ev.falseAlarms.length <= 2, `too many false alarms: ${ev.falseAlarms.length} (max 2)`);
  assert.ok(
    ev.precision >= 0.8,
    `precision ${(ev.precision * 100).toFixed(1)}% is below 80% (${ev.matchedDefects.size}/${ev.matchedDefects.size + ev.falseAlarms.length})`,
  );
});
