import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLogCapture, makeTempDir } from "./helpers.js";

// Choose the probe names, so a name collision can be forced.
const names: { queue: string[] } = { queue: [] };

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) => {
      const next = names.queue.shift();
      return next === undefined ? actual.randomBytes(size) : Buffer.from(next, "hex");
    },
  };
});

const { runCli } = await import("../src/cli.js");

async function check(root: string) {
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
`,
  );
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(["check"], {
    env: { HOLT_CONFIG: configPath },
    stdout: out.stream,
    stderr: err.stream,
  });
  return { code, stdout: out.text() };
}

describe("holt-admin check probe names", () => {
  it("tries another name when the first is taken, and leaves the other file alone", async () => {
    const root = makeTempDir();
    const taken = join(root, ".hc-aaaaaaaa");
    writeFileSync(taken, "not mine");
    // web_socket: collides, then succeeds. agent_socket: succeeds at once.
    names.queue = ["aaaaaaaa", "bbbbbbbb", "cccccccc"];
    const result = await check(root);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(result.stdout).toMatch(/^PASS agent_socket:/m);
    expect(existsSync(taken)).toBe(true);
    expect(existsSync(join(root, ".hc-bbbbbbbb"))).toBe(false);
  });

  it("fails after a few collisions and still does not remove the other file", async () => {
    const root = makeTempDir();
    const taken = join(root, ".hc-aaaaaaaa");
    writeFileSync(taken, "not mine");
    names.queue = Array.from({ length: 5 }, () => "aaaaaaaa");
    const result = await check(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL web_socket:/m);
    expect(existsSync(taken)).toBe(true);
  });
});
