import { existsSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { startServer } from "../src/runtime.js";
import { listenOnUnixSocket, lookupGroupId } from "../src/sockets.js";
import {
  allowEveryone,
  createLogCapture,
  getOverSocket,
  makeConfig,
  makeTempDir,
} from "./helpers.js";

/** A request with a body over a Unix socket. */
function postOverSocket(
  socketPath: string,
  path: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: text });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("the agent socket of a running server", () => {
  it("is 0660, serves only the event route, and refuses an event with no token", async () => {
    const config = makeConfig(makeTempDir());
    const capture = createLogCapture();
    const server = await startServer(config, {
      env: {},
      logStream: capture.stream,
      identity: allowEveryone,
    });
    try {
      const socket = config.listen.agent_socket;
      expect(statSync(socket).isSocket()).toBe(true);
      expect(statSync(socket).mode & 0o777).toBe(0o660);
      expect(statSync(config.listen.web_socket).mode & 0o777).toBe(0o600);

      for (const path of ["/api/status", "/api/sessions", "/healthz", "/", "/pair", "/audit"]) {
        const answer = await getOverSocket(socket, path);
        expect(answer, path).toEqual({ status: 404, body: '{"error":"not_found"}' });
      }
      const refused = await postOverSocket(
        socket,
        "/internal/agent-event",
        JSON.stringify({ event: "Stop", session_id: "holt-00000000" }),
      );
      expect(refused).toEqual({ status: 401, body: '{"error":"unauthorized"}' });
      const wrong = await postOverSocket(
        socket,
        "/internal/agent-event",
        JSON.stringify({ event: "Stop", session_id: "holt-00000000" }),
        { authorization: `Bearer hst_${"0".repeat(64)}` },
      );
      expect(wrong.status).toBe(401);

      // The event route is not on the web socket (which the agent cannot reach anyway):
      // there a token is no way in, and the sign-in rules answer first.
      const onWeb = await postOverSocket(
        config.listen.web_socket,
        "/internal/agent-event",
        JSON.stringify({ event: "Stop", session_id: "holt-00000000" }),
        { origin: "https://holt.example.ts.net", authorization: `Bearer hst_${"0".repeat(64)}` },
      );
      expect(onWeb.status).toBe(401);
      expect(onWeb.body).not.toContain('"ok"');
      expect(server.agentApp.server.maxConnections).toBe(32);
      expect(server.agentApp.server.requestTimeout).toBe(5_000);
      expect(server.agentApp.server.keepAliveTimeout).toBe(5_000);
    } finally {
      await server.close();
    }
    expect(existsSync(config.listen.agent_socket)).toBe(false);
  });

  it("is given to the group that was asked for", async () => {
    const group = process.getgid!();
    // The service's own group stands in for `agent`: a group the process belongs to.
    const etcGroup = join(makeTempDir(), "group");
    writeFileSync(etcGroup, `agent:x:${group}:\n`);
    expect(lookupGroupId("agent", etcGroup)).toBe(group);
    const server = createServer();
    const path = join(makeTempDir(), "g.sock");
    await listenOnUnixSocket(server, path, { mode: 0o660, group });
    try {
      const stat = statSync(path);
      expect(stat.mode & 0o777).toBe(0o660);
      expect(stat.gid).toBe(group);
    } finally {
      server.close();
    }
  });

  it("is not bound when the group cannot be given, and nothing is left behind", async () => {
    if (process.getuid!() === 0) {
      return; // root may give a file to any group
    }
    const stranger = Math.max(...(process.getgroups?.() ?? [0]), process.getgid!()) + 4242;
    const server = createServer();
    const path = join(makeTempDir(), "g.sock");
    await expect(
      listenOnUnixSocket(server, path, { mode: 0o660, group: stranger }),
    ).rejects.toThrow(/must belong to that group/);
    expect(server.listening).toBe(false);
  });

  it("refuses to start in production without the agent group, before anything is created", async () => {
    const config = makeConfig(makeTempDir());
    await expect(
      startServer(config, {
        env: {},
        logStream: createLogCapture().stream,
        agentSocketGroup: "no-such-group-xyz",
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(existsSync(config.listen.web_socket)).toBe(false);
    expect(existsSync(config.listen.agent_socket)).toBe(false);
    expect(existsSync(join(config.data_dir, "holt.db"))).toBe(false);
  });
});

describe("lookupGroupId", () => {
  it("reads the numeric id of a group, and nothing for one that is not there", () => {
    const file = join(makeTempDir(), "group");
    writeFileSync(file, "root:x:0:\nagent:x:1002:holt\nagentx:x:1003:\nbad:x:abc:\n");
    expect(lookupGroupId("agent", file)).toBe(1002);
    expect(lookupGroupId("agentx", file)).toBe(1003);
    expect(lookupGroupId("bad", file)).toBeUndefined();
    expect(lookupGroupId("ghost", file)).toBeUndefined();
    expect(lookupGroupId("agent", join(makeTempDir(), "missing"))).toBeUndefined();
  });
});
