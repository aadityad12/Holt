import { createServer } from "node:net";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_SOCKET_PATH_BYTES } from "../src/socket-path.js";
import { closeServer, listenOnUnixSocket } from "../src/sockets.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

// Choose the probe names, so a name collision can be forced. Each queued
// number is the index of the next character the name generator draws.
const draws: { queue: number[] } = { queue: [] };

/** Makes the generator draw exactly these names, character by character. */
function queueNames(...names: string[]): void {
  draws.queue = names.flatMap((name) => [...name].map((char) => ALPHABET.indexOf(char)));
}

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomInt: (...args: unknown[]) => {
      const next = draws.queue.shift();
      return next === undefined ? (actual.randomInt as (...a: unknown[]) => number)(...args) : next;
    },
  };
});

const { runCli } = await import("../src/cli.js");

async function check(
  root: string,
  webSocket = join(root, "web.sock"),
  agentSocket = join(root, "agent.sock"),
) {
  const configPath = join(root, "config.toml");
  writeFileSync(
    configPath,
    `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${webSocket}"
agent_socket = "${agentSocket}"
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

/** A directory under `root` that leaves exactly `room` bytes for a socket file name. */
function dirWithRoom(root: string, room: number): string {
  // The path limit is MAX_SOCKET_PATH_BYTES: directory, "/", then the name.
  const total = MAX_SOCKET_PATH_BYTES - room - 1;
  const dir = join(root, "d".repeat(total - Buffer.byteLength(root) - 1));
  mkdirSync(dir);
  expect(Buffer.byteLength(dir)).toBe(total);
  return dir;
}

describe("holt-admin check probe names", () => {
  it("tries another name when the first is taken, and leaves the other file alone", async () => {
    const root = makeTempDir();
    const taken = join(root, ".hc-aaaaaaaa");
    writeFileSync(taken, "not mine");
    // web_socket: collides, then succeeds. agent_socket: succeeds at once.
    queueNames("aaaaaaaa", "bbbbbbbb", "cccccccc");
    const result = await check(root);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(result.stdout).toMatch(/^PASS agent_socket:/m);
    expect(readFileSync(taken, "utf8")).toBe("not mine");
    expect(existsSync(join(root, ".hc-bbbbbbbb"))).toBe(false);
  });

  it("fails after every attempt collided and still does not remove the other files", async () => {
    const root = makeTempDir();
    const names = Array.from({ length: 8 }, (_, index) => `aaaaaaa${String(index)}`);
    for (const name of names) {
      writeFileSync(join(root, `.hc-${name}`), "not mine");
    }
    queueNames(...names);
    const result = await check(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL web_socket:/m);
    for (const name of names) {
      expect(readFileSync(join(root, `.hc-${name}`), "utf8")).toBe("not mine");
    }
  });

  it("passes when the directory leaves exactly 1 byte for a file name", async () => {
    const root = makeTempDir();
    const dir = dirWithRoom(root, 1);
    const web = join(dir, "w");
    expect(Buffer.byteLength(web)).toBe(MAX_SOCKET_PATH_BYTES);
    const result = await check(root, web);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("never gives a probe the name of a configured socket, even with 1 byte", async () => {
    const root = makeTempDir();
    const dir = dirWithRoom(root, 1);
    const live = [createServer(), createServer()];
    await listenOnUnixSocket(live[0] as ReturnType<typeof createServer>, join(dir, "w"));
    await listenOnUnixSocket(live[1] as ReturnType<typeof createServer>, join(dir, "a"));
    try {
      // The generator is made to draw both real names first, then a free one.
      queueNames("w", "a", "z", "w", "a", "y");
      const result = await check(root, join(dir, "w"), join(dir, "a"));
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^PASS web_socket:/m);
      expect(result.stdout).toMatch(/^PASS agent_socket:/m);
      // Both real sockets are still there and still answer.
      expect(readdirSync(dir).sort()).toEqual(["a", "w"]);
      expect(draws.queue).toEqual([]);
    } finally {
      for (const server of live) {
        await closeServer(server);
      }
    }
  });

  it("retries a taken 1-byte name", async () => {
    const root = makeTempDir();
    const dir = dirWithRoom(root, 1);
    writeFileSync(join(dir, "z"), "not mine");
    queueNames("z", "y");
    const result = await check(root, join(dir, "w"));
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(readFileSync(join(dir, "z"), "utf8")).toBe("not mine");
    expect(readdirSync(dir)).toEqual(["z"]);
  });

  it("uses a dot and what fits when 2 to 11 bytes are left", async () => {
    const root = makeTempDir();
    const dir = dirWithRoom(root, 2);
    queueNames("q");
    const result = await check(root, join(dir, "ww"));
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(draws.queue).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });
});
