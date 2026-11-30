import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { type Server } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLogCapture, makeTempDir } from "./helpers.js";

/** Runs right after a probe server has closed, and before the check goes on. */
const hooks: { afterClose?: (path: string) => Promise<void> } = {};

vi.mock("../src/sockets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sockets.js")>();
  return {
    ...actual,
    closeServer: async (server: Server) => {
      const address = server.address();
      await actual.closeServer(server);
      if (typeof address === "string") {
        await hooks.afterClose?.(address);
      }
    },
  };
});

const { runCli } = await import("../src/cli.js");
const { closeServer, listenOnUnixSocket } = await import("../src/sockets.js");
const { createServer } = await import("node:net");

describe("holt-admin check probe cleanup", () => {
  it("does not delete a second check's probe that took the same name while this one was closing", async () => {
    const root = makeTempDir();
    writeFileSync(
      join(root, "config.toml"),
      `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
`,
    );

    const second: Server[] = [];
    const reused: string[] = [];
    hooks.afterClose = async (path) => {
      // Node has already removed the first check's probe. A second, concurrent
      // check now binds a probe with the very same name.
      if (second.length === 0 && path.startsWith(join(root, ".hc-"))) {
        const server = createServer();
        await listenOnUnixSocket(server, path);
        second.push(server);
        reused.push(path);
      }
    };
    try {
      const out = createLogCapture();
      const code = await runCli(["check"], {
        env: { HOLT_CONFIG: join(root, "config.toml") },
        stdout: out.stream,
        stderr: createLogCapture().stream,
      });
      expect(code).toBe(0);
      expect(out.text()).toMatch(/^PASS web_socket:/m);

      expect(reused).toHaveLength(1);
      // The second check's probe is still there, and still a socket.
      expect(lstatSync(reused[0] as string).isSocket()).toBe(true);
      expect(readdirSync(root).filter((name) => name.startsWith(".hc-"))).toEqual([
        reused[0]?.slice(root.length + 1),
      ]);
    } finally {
      delete hooks.afterClose;
      for (const server of second) {
        await closeServer(server);
      }
    }
  });
});
