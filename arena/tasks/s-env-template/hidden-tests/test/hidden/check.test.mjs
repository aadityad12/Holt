import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const ENV_URL = pathToFileURL(join(ROOT, "src/env.mjs")).href;
const CLI_PATH = join(ROOT, "src/cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

let envModPromise;
function loadEnv() {
  envModPromise ??= import(ENV_URL);
  return envModPromise;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-env-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
}

test("parseEnv handles CRLF, blank lines, comment lines, and export prefix", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    "",
    "   \t  ",
    "# top comment",
    "  \t# indented comment",
    "export HOST=localhost",
    "export\tPORT=8080",
    "PLAIN=ok",
  ].join("\r\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, { HOST: "localhost", PORT: "8080", PLAIN: "ok" });
});

test("parseEnv splits on first equals sign and trims key and unquoted whitespace", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    "  DATABASE_URL = postgres://u:p@host/db?ssl=true&opt=1   ",
    "EMPTY=",
    "SPACED_EMPTY=   \t ",
    "BASE64=abc==   ",
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    DATABASE_URL: "postgres://u:p@host/db?ssl=true&opt=1",
    EMPTY: "",
    SPACED_EMPTY: "",
    BASE64: "abc==",
  });
});

test("parseEnv strips unquoted inline comments only when preceded by space or tab", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    "WITH_SPACE=bar # trailing comment",
    "WITH_TAB=baz\t# tabbed comment",
    "URL=https://example.com/path#fragment",
    "COLOR=#ff00aa",
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    WITH_SPACE: "bar",
    WITH_TAB: "baz",
    URL: "https://example.com/path#fragment",
    COLOR: "#ff00aa",
  });
});

test("parseEnv parses single-quoted values literally with optional trailing comment", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    "LITERAL='keep \\n \\t # inside' # after quote",
    "EMPTY_SQ=''",
    "SPACES='  padded  '   ",
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    LITERAL: "keep \\n \\t # inside",
    EMPTY_SQ: "",
    SPACES: "  padded  ",
  });
});

test("parseEnv parses double-quoted escape sequences and hash characters", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    'ESCAPED="a\\nb\\rc\\td\\"e\\\\f" # trailing note',
    'HASH="value # not a comment"',
    'EMPTY_DQ=""',
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    ESCAPED: 'a\nb\rc\td"e\\f',
    HASH: "value # not a comment",
    EMPTY_DQ: "",
  });
});

test("parseEnv overwrites duplicate keys with the later valid definition", async () => {
  const { parseEnv } = await loadEnv();
  const input = ["STAGE=dev", "STAGE=prod", 'STAGE="unclosed', "OTHER=1", "OTHER=2"].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(values, { STAGE: "prod", OTHER: "2" });
  assert.deepEqual(
    errors.map((e) => e.line),
    [3],
  );
});

test("parseEnv reports malformed lines, invalid keys, unclosed quotes, bad escapes, and trailing junk", async () => {
  const { parseEnv } = await loadEnv();
  const input = [
    "GOOD=1",
    "MISSING_EQUALS",
    "lower_key=1",
    "1LEADING_DIGIT=1",
    "BAD-DASH=1",
    'UNCLOSED_DQ="abc',
    "UNCLOSED_SQ='xyz",
    'BAD_ESC="\\q"',
    'TRAILING_DQ="ok" junk',
    "TRAILING_SQ='ok' junk",
    "exportNO_SPACE=1",
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(values, { GOOD: "1" });
  assert.deepEqual(
    errors.map((e) => e.line),
    [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  for (const err of errors) {
    assert.equal(typeof err.message, "string");
    assert.ok(err.message.length > 0);
  }
});

test("validateEnv handles strings, empty strings, optional omissions, defaults, and required errors", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    REQ_STR: { type: "string", required: true },
    OPT_STR: { type: "string" },
    DEF_STR: { type: "string", default: "fallback" },
    EMPTY_OK: { type: "string", required: true, default: "unused" },
  };

  const ok = validateEnv({ REQ_STR: "hi", EMPTY_OK: "" }, schema);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.resolved, {
    REQ_STR: "hi",
    DEF_STR: "fallback",
    EMPTY_OK: "",
  });
  assert.equal(Object.hasOwn(ok.resolved, "OPT_STR"), false);

  const missing = validateEnv({}, schema);
  assert.equal(missing.ok, false);
  assert.deepEqual(
    missing.errors.map((e) => e.key),
    ["REQ_STR"],
  );
  assert.equal(missing.resolved.EMPTY_OK, "unused");
});

test("validateEnv parses signed safe integers and rejects floats, whitespace, junk, and unsafe integers", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    NEG: { type: "int" },
    ZERO: { type: "int" },
    BIG: { type: "int" },
    FLOAT: { type: "int" },
    PADDED: { type: "int" },
    JUNK: { type: "int" },
    UNSAFE: { type: "int" },
  };

  const ok = validateEnv({ NEG: "-42", ZERO: "0", BIG: "9007199254740991" }, schema);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.resolved, { NEG: -42, ZERO: 0, BIG: 9007199254740991 });

  const bad = validateEnv(
    { FLOAT: "3.14", PADDED: " 5 ", JUNK: "10px", UNSAFE: "9007199254740992" },
    schema,
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.errors.map((e) => e.key),
    ["FLOAT", "JUNK", "PADDED", "UNSAFE"],
  );
});

test("validateEnv enforces inclusive min and max integer bounds", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    PORT: { type: "int", min: 1, max: 100 },
  };

  assert.equal(validateEnv({ PORT: "1" }, schema).ok, true);
  assert.equal(validateEnv({ PORT: "100" }, schema).ok, true);
  assert.equal(validateEnv({ PORT: "0" }, schema).ok, false);
  assert.equal(validateEnv({ PORT: "101" }, schema).ok, false);
});

test("validateEnv parses case-insensitive booleans and rejects other strings", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    A: { type: "bool" },
    B: { type: "bool" },
    C: { type: "bool" },
    D: { type: "bool" },
  };

  const ok = validateEnv({ A: "TRUE", B: "False", C: "1", D: "0" }, schema);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.resolved, { A: true, B: false, C: true, D: false });

  for (const invalid of ["yes", "no", "on", "2", ""]) {
    const res = validateEnv({ A: invalid }, schema);
    assert.equal(res.ok, false, `expected "${invalid}" to be rejected`);
    assert.deepEqual(
      res.errors.map((e) => e.key),
      ["A"],
    );
  }
});

test("validateEnv enforces exact enum matches", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    MODE: { type: "enum", values: ["dev", "prod"], default: "dev" },
  };

  assert.deepEqual(validateEnv({ MODE: "prod" }, schema).resolved, { MODE: "prod" });
  assert.deepEqual(validateEnv({}, schema).resolved, { MODE: "dev" });
  assert.equal(validateEnv({ MODE: "PROD" }, schema).ok, false);
  assert.equal(validateEnv({ MODE: "staging" }, schema).ok, false);
});

test("validateEnv reports unknown keys in strict mode and sorts all errors lexicographically", async () => {
  const { validateEnv } = await loadEnv();
  const schema = {
    Z_REQ: { type: "string", required: true },
    M_INT: { type: "int" },
  };

  const nonStrict = validateEnv({ Z_REQ: "ok", EXTRA_A: "1" }, schema);
  assert.equal(nonStrict.ok, true);

  const strict = validateEnv({ M_INT: "bad", EXTRA_B: "1", EXTRA_A: "2" }, schema, {
    strict: true,
  });
  assert.equal(strict.ok, false);
  assert.deepEqual(
    strict.errors.map((e) => e.key),
    ["EXTRA_A", "EXTRA_B", "M_INT", "Z_REQ"],
  );
});

test("CLI prints sorted JSON with trailing newline and exits 0 on valid input", () => {
  withTempDir((dir) => {
    const envPath = join(dir, ".env");
    const schemaPath = join(dir, "schema.json");
    writeFileSync(envPath, "Z_KEY=last\nA_KEY=42\nB_KEY=TRUE\n");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        Z_KEY: { type: "string", required: true },
        A_KEY: { type: "int", required: true },
        B_KEY: { type: "bool", required: true },
        C_DEF: { type: "string", default: "d" },
      }),
    );

    const res = runCli(["--env", envPath, "--schema", schemaPath, "--strict"]);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.endsWith("\n"), "stdout must end with a newline");
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed, { A_KEY: 42, B_KEY: true, C_DEF: "d", Z_KEY: "last" });
    assert.deepEqual(Object.keys(parsed), ["A_KEY", "B_KEY", "C_DEF", "Z_KEY"]);
  });
});

test("CLI writes errors to stderr and exits 1 on parse or validation failure", () => {
  withTempDir((dir) => {
    const envPath = join(dir, ".env");
    const schemaPath = join(dir, "schema.json");
    writeFileSync(envPath, "BAD LINE\nA_KEY=nope\nUNKNOWN=x\n");
    writeFileSync(schemaPath, JSON.stringify({ A_KEY: { type: "int", required: true } }));

    const res = runCli(["--env", envPath, "--schema", schemaPath, "--strict"]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /A_KEY/);
    assert.match(res.stderr, /UNKNOWN/);
  });
});

test("CLI exits 2 on bad flags, missing files, or invalid schema JSON", () => {
  withTempDir((dir) => {
    const envPath = join(dir, ".env");
    const badSchemaPath = join(dir, "bad.json");
    const arrSchemaPath = join(dir, "arr.json");
    writeFileSync(envPath, "A=1\n");
    writeFileSync(badSchemaPath, "{not-json");
    writeFileSync(arrSchemaPath, "[]");
    const goodSchemaPath = join(dir, "good.json");
    writeFileSync(goodSchemaPath, JSON.stringify({ A: { type: "int" } }));

    // A command that always fails has not checked anything.
    assert.equal(runCli(["--env", envPath, "--schema", goodSchemaPath]).status, 0);
    assert.equal(runCli(["--unknown"]).status, 2);
    assert.equal(runCli(["--env", envPath]).status, 2);
    assert.equal(runCli(["--env", join(dir, "missing.env"), "--schema", badSchemaPath]).status, 2);
    assert.equal(runCli(["--env", envPath, "--schema", badSchemaPath]).status, 2);
    assert.equal(runCli(["--env", envPath, "--schema", arrSchemaPath]).status, 2);
  });
});
