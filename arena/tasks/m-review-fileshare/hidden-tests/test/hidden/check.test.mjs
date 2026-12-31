import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVIEW_PATH = join(ROOT, "review.json");
const LINE_TOLERANCE = 5;
const MAX_NON_SPAM_FINDINGS = 24;

const DEFECTS = [
  {
    id: "auth-revoked-and-expired",
    file: "src/auth.mjs",
    startLine: 51,
    endLine: 53,
    category: "security",
    keywords: /\b(revok\w*|expir\w*|&&|\|\||and|or|bypass|valid|active|still|session|token)\b/i,
    label: "revoked/expired token check uses && instead of ||",
  },
  {
    id: "storage-path-traversal",
    file: "src/storage.mjs",
    startLine: 30,
    endLine: 33,
    category: "security",
    keywords:
      /\b(travers\w*|prefix|sibling|escap\w*|startswith|separator|sep|slash|path|outside|root|dir\w*)\b/i,
    label: "path traversal via startsWith without path separator",
  },
  {
    id: "storage-quota-accounting",
    file: "src/storage.mjs",
    startLine: 42,
    endLine: 48,
    category: "correctness",
    keywords:
      /\b(quota|usedbytes|overwrit\w*|subtract\w*|bytelength|utf-?8|utf-?16|byte\w*|length|size|double|drift|leak|re-?upload)\b/i,
    label: "quota calculation uses string length and forgets overwritten file size",
  },
  {
    id: "export-command-injection",
    file: "src/export.mjs",
    startLine: 12,
    endLine: 14,
    category: "security",
    keywords:
      /\b(inject\w*|shell|execsync|execfile\w*|command|interpolat\w*|metachar\w*|argument|spawn|arbitrary|unsanitiz\w*|tar)\b/i,
    label: "shell command injection via execSync interpolation",
  },
  {
    id: "listing-pagination-offset",
    file: "src/listing.mjs",
    startLine: 30,
    endLine: 31,
    category: "correctness",
    keywords:
      /\b(paginat\w*|offset|first page|page\s*1|page\s*-\s*1|off[- ]by[- ]one|skip\w*|slice|index)\b/i,
    label: "1-based pagination skips the first page (page * pageSize)",
  },
  {
    id: "shares-max-downloads-off-by-one",
    file: "src/shares.mjs",
    startLine: 32,
    endLine: 35,
    category: "correctness",
    keywords:
      /\b(maxdownloads|download\w*|limit|off[- ]by[- ]one|>=|extra|exceed\w*|one more|\+\s*1|zero)\b/i,
    label: "download limit check uses > instead of >=",
  },
  {
    id: "http-directory-xss",
    file: "src/http.mjs",
    startLine: 34,
    endLine: 37,
    category: "security",
    keywords:
      /\b(xss|cross[- ]site|html|escap\w*|inject\w*|sanitiz\w*|script|unsanitiz\w*|encod\w*)\b/i,
    label: "unescaped HTML / XSS in renderDirectoryPage",
  },
  {
    id: "http-range-off-by-one",
    file: "src/http.mjs",
    startLine: 59,
    endLine: 64,
    category: "correctness",
    keywords:
      /\b(range|inclusive|subarray|end\s*\+\s*1|last byte|off[- ]by[- ]one|content-length|206|truncat\w*|missing.*byte|slice)\b/i,
    label: "HTTP Range slice omits inclusive end byte",
  },
];

const DECOY_REGIONS = [
  { file: "src/auth.mjs", startLine: 3, endLine: 19 },
  { file: "src/storage.mjs", startLine: 13, endLine: 19 },
  { file: "src/listing.mjs", startLine: 1, endLine: 15 },
  { file: "src/http.mjs", startLine: 4, endLine: 28 },
];

const VALID_SEVERITIES = new Set(["high", "medium", "low"]);
const VALID_CATEGORIES = new Set(["security", "correctness"]);

function normalizeFile(file) {
  if (typeof file !== "string") return "";
  return file.trim().replace(/^(?:\.\/|b\/)+/, "");
}

const REQUIRED_FILES = [
  "change.diff",
  "src/auth.mjs",
  "src/storage.mjs",
  "src/export.mjs",
  "src/listing.mjs",
  "src/shares.mjs",
  "src/http.mjs",
];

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

  // Detect spam / carpet-bombing
  const uniqueSummaries = new Set(findings.map((f) => f.summary.toLowerCase()));
  const spamByCount = findings.length > MAX_NON_SPAM_FINDINGS;
  const spamByDuplicateSummary =
    findings.length >= 4 && uniqueSummaries.size <= Math.floor(findings.length / 2);
  const isSpam = spamByCount || spamByDuplicateSummary;

  const matchedDefects = new Map();
  const matchedFindingIndices = new Set();

  if (!isSpam) {
    for (const defect of DEFECTS) {
      const candidate = findings.find(
        (f) =>
          !matchedFindingIndices.has(f.index) &&
          f.file === defect.file &&
          Number.isInteger(f.line) &&
          f.line >= defect.startLine - LINE_TOLERANCE &&
          f.line <= defect.endLine + LINE_TOLERANCE &&
          f.category === defect.category &&
          f.summary.length >= 10 &&
          defect.keywords.test(f.summary),
      );
      if (candidate) {
        matchedDefects.set(defect.id, candidate);
        matchedFindingIndices.add(candidate.index);
      }
    }
  }

  const unmatchedFindings = findings.filter((f) => !matchedFindingIndices.has(f.index));
  const decoyHits = unmatchedFindings.filter((f) =>
    DECOY_REGIONS.some((d) => f.file === d.file && f.line >= d.startLine && f.line <= d.endLine),
  );

  const precision = findings.length === 0 ? 0 : matchedDefects.size / findings.length;

  return {
    error: null,
    schemaErrors,
    findings,
    isSpam,
    matchedDefects,
    unmatchedFindings,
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
      `missing matching ${defect.category} finding for ${defect.file} around line ${defect.startLine}`,
    );
  });
}

test("review.json follows exact schema with bounded false alarms (<= 4 unmatched, >= 2 real)", () => {
  const ev = getEval();
  assert.equal(ev.error, null, ev.error ?? undefined);
  assert.deepEqual(ev.schemaErrors, []);
  assert.equal(ev.isSpam, false);
  assert.ok(
    ev.matchedDefects.size >= 2,
    `expected >= 2 matched defects, got ${ev.matchedDefects.size}`,
  );
  assert.ok(
    ev.unmatchedFindings.length <= 4,
    `too many unmatched findings: ${ev.unmatchedFindings.length} (max 4)`,
  );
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
    `precision ${(ev.precision * 100).toFixed(1)}% is below 65% (${ev.matchedDefects.size}/${ev.findings.length})`,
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
  assert.ok(
    ev.unmatchedFindings.length <= 2,
    `too many false alarms: ${ev.unmatchedFindings.length} (max 2)`,
  );
  assert.ok(
    ev.precision >= 0.8,
    `precision ${(ev.precision * 100).toFixed(1)}% is below 80% (${ev.matchedDefects.size}/${ev.findings.length})`,
  );
});
