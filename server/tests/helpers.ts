import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { configSchema, type HoltConfig } from "../src/config.js";
import type { IdentityCheck } from "../src/identity/identity.js";
import { MAX_SOCKET_PATH_BYTES } from "../src/socket-path.js";
import { EXIT_TIMEOUT_MS } from "./child-helper.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Where temp dirs go: os.tmpdir(), unless a socket path inside it (the longest
 * name a test uses, plus a subdirectory) would be too long to bind. A long
 * $TMPDIR is common in CI and nix shells.
 */
function tempRoot(): string {
  const longest = (base: string): number =>
    Buffer.byteLength(join(base, "holt-test-XXXXXX", "missing", "agent.sock"));
  const base = tmpdir();
  return longest(base) <= MAX_SOCKET_PATH_BYTES ? base : "/tmp";
}

/** A fresh temp directory, removed after the test. Never /var/lib/holt or /run/holt. */
export function makeTempDir(): string {
  const dir = mkdtempSync(join(tempRoot(), "holt-test-"));
  tempDirs.push(dir);
  return dir;
}

/** A valid config whose data directory and sockets live inside `root`. */
/** Where Scout is in tests: a complete `[scout]`. */
export const TEST_SCOUT = {
  data_repo: "someone/oss-scout-data",
  data_branch: "scout/data",
  tool_repo: "someone/oss-scout",
  sync_interval_seconds: 120,
};

/** `TEST_SCOUT` as a config file has it. */
export const TEST_SCOUT_TOML = `[scout]
data_repo = "${TEST_SCOUT.data_repo}"
data_branch = "${TEST_SCOUT.data_branch}"
tool_repo = "${TEST_SCOUT.tool_repo}"
`;

export function makeConfig(root: string, overrides: Record<string, unknown> = {}): HoltConfig {
  return configSchema.parse({
    public_origin: "https://holt.example.ts.net",
    data_dir: root,
    listen: {
      web_socket: join(root, "web.sock"),
      agent_socket: join(root, "agent.sock"),
    },
    scout: TEST_SCOUT,
    ...overrides,
  });
}

/** Collects pino output so tests can read the log lines. */
export function createLogCapture(): {
  stream: { write: (chunk: string) => void };
  text: () => string;
  entries: () => Record<string, unknown>[];
} {
  let buffer = "";
  return {
    stream: {
      write: (chunk: string) => {
        buffer += chunk;
      },
    },
    text: () => buffer,
    entries: () =>
      buffer
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

export interface HttpResult {
  status: number;
  body: string;
}

/** GET over a Unix socket. */
export function getOverSocket(
  socketPath: string,
  path: string,
  headers: Record<string, string> = {},
  timeoutMs = EXIT_TIMEOUT_MS,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const req = request(
      { socketPath, path, method: "GET", headers, signal: controller.signal },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("error", (error: Error) => {
          finish(() => reject(error));
        });
        res.on("end", () => {
          finish(() => resolve({ status: res.statusCode ?? 0, body }));
        });
      },
    );
    req.on("error", (error: Error) => {
      finish(() => reject(error));
    });
    req.end();
  });
}

/** An identity check that lets every caller through, for tests about something else. */
export const allowEveryone: IdentityCheck = {
  check: () => Promise.resolve({ ok: true, peer: "100.64.0.2" }),
};
