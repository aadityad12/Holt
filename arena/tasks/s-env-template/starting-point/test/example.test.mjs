import assert from "node:assert/strict";
import test from "node:test";
import { parseEnv, validateEnv } from "../src/env.mjs";

test("parses basic key-value pairs and comments", () => {
  const input = [
    "# App config",
    "HOST=localhost",
    "PORT=3000 # default port",
    'GREETING="hello\\nworld"',
  ].join("\n");

  const { values, errors } = parseEnv(input);
  assert.deepEqual(errors, []);
  assert.deepEqual(values, {
    HOST: "localhost",
    PORT: "3000",
    GREETING: "hello\nworld",
  });
});

test("validates typed fields and defaults", () => {
  const schema = {
    HOST: { type: "string", required: true },
    PORT: { type: "int", default: 8080, min: 1, max: 65535 },
    DEBUG: { type: "bool", default: false },
  };
  const result = validateEnv({ HOST: "127.0.0.1", DEBUG: "true" }, schema);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.resolved, {
    HOST: "127.0.0.1",
    PORT: 8080,
    DEBUG: true,
  });
});
