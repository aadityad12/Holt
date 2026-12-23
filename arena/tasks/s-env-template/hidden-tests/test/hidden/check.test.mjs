import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv, validateEnv } from "../../src/env.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("source files pass node --check", () => {
  for (const rel of ["src/env.mjs", "src/cli.mjs"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, rel)]);
  }
});

test("parseEnv handles CRLF, export prefix, inline comments, quotes, and duplicates", () => {
  const input = [
    "  # full line comment",
    "",
    "export API_URL=https://example.com/a#frag",
    "TAG=v1 # trailing comment",
    "SINGLE='keep \\n # literal' # comment after single quote",
    'DOUBLE="line1\\nline2\\t\\"quoted\\"\\\\end"  # comment after double quote',
    "DUP=first",
    "DUP=second",
    "EMPTY=",
  ].join("\r\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    API_URL: "https://example.com/a#frag",
    TAG: "v1",
    SINGLE: "keep \\n # literal",
    DOUBLE: 'line1\nline2\t"quoted"\\end',
    DUP: "second",
    EMPTY: "",
  });
});

test("parseEnv reports malformed lines, invalid keys, unclosed quotes, and bad escapes with 1-based lines", () => {
  const input = [
    "GOOD=1",
    "NO_EQUALS_HERE",
    "bad_lower=1",
    "1BAD=1",
    'UNCLOSED="abc',
    "SINGLE_UNCLOSED='xyz",
    'BAD_ESC="\\q"',
    'TRAILING="ok" extra',
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(values, { GOOD: "1" });
  assert.deepEqual(
    errors.map((e) => e.line),
    [2, 3, 4, 5, 6, 7, 8],
  );
});

test("validateEnv checks int bounds, bool forms, enum, required, defaults, and strict mode", () => {
  const schema = {
    NAME: { type: "string", required: true },
    PORT: { type: "int", min: 1, max: 100 },
    ENABLED: { type: "bool" },
    MODE: { type: "enum", values: ["dev", "prod"], default: "dev" },
  };

  const okRes = validateEnv({ NAME: "", PORT: "100", ENABLED: "0" }, schema, { strict: true });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.resolved, { NAME: "", PORT: 100, ENABLED: false, MODE: "dev" });

  const badRes = validateEnv(
    { PORT: "3.14", ENABLED: "yes", MODE: "staging", EXTRA: "1" },
    schema,
    { strict: true },
  );
  assert.equal(badRes.ok, false);
  assert.deepEqual(
    badRes.errors.map((e) => e.key),
    ["ENABLED", "EXTRA", "MODE", "NAME", "PORT"],
  );

  const intEdge = validateEnv({ NAME: "x", PORT: "101", ENABLED: "TRUE" }, schema);
  assert.equal(intEdge.ok, false);
  assert.deepEqual(
    intEdge.errors.map((e) => e.key),
    ["PORT"],
  );

  const intJunk = validateEnv({ NAME: "x", PORT: "10px", ENABLED: "1" }, schema);
  assert.equal(intJunk.ok, false);
  assert.deepEqual(
    intJunk.errors.map((e) => e.key),
    ["PORT"],
  );
});

test("CLI runs end-to-end with sorted JSON output and proper exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-env-cli-"));
  try {
    const envPath = join(dir, ".env");
    const schemaPath = join(dir, "schema.json");
    writeFileSync(envPath, "Z_KEY=last\nA_KEY=42\nB_KEY=1\n");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        Z_KEY: { type: "string", required: true },
        A_KEY: { type: "int", required: true },
        B_KEY: { type: "bool", required: true },
      }),
    );

    const ok = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "--env", envPath, "--schema", schemaPath, "--strict"],
      { encoding: "utf8" },
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, '{"A_KEY":42,"B_KEY":true,"Z_KEY":"last"}\n');

    writeFileSync(envPath, "Z_KEY=last\nA_KEY=not-an-int\nB_KEY=1\nUNKNOWN=x\n");
    const invalid = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "--env", envPath, "--schema", schemaPath, "--strict"],
      { encoding: "utf8" },
    );
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /A_KEY/);
    assert.match(invalid.stderr, /UNKNOWN/);

    const badArgs = spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "--unknown"], {
      encoding: "utf8",
    });
    assert.equal(badArgs.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
