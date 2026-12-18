/**
 * Boundary: Holt never hands a token back (docs/threat-model.md §4, "Read
 * tokens"). One recorded session goes through most routes and their error
 * paths, with token-shaped values planted in what GitHub, ntfy, git, agentctl,
 * the agent's hook and its terminal say. Every response, the audit table, the
 * whole database, the log and the archived transcript are then searched.
 *
 * Every value is built at run time: none is written in this file.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../../src/credentials.js";
import { setExactSecrets } from "../../src/redact.js";
import { createSessionRunner } from "../../src/sessions/runner.js";
import { createAgentctlRunner } from "../../src/workspaces/agentctl.js";
import { ORIGIN, overSocket, PHONE, startFullApp, UPGRADE_HEADERS } from "./full-app.js";
import { PROVIDER } from "./providers.js";

afterEach(() => {
  setExactSecrets([]);
});

const made = (prefix: string, filler: string, length: number): string =>
  [...prefix.split(" "), filler.repeat(length)].join("_");

/** Holt's three service credentials, and token shapes it never loaded. */
const CREDENTIALS = {
  githubRead: made("github pat", "R", 40),
  githubDispatch: made("ghp", "D", 36),
  ntfyToken: made("tk", "n", 29),
};
const STRAYS = [made("gho", "z", 36), made("hst", "0f", 32), made("github pat", "S", 40)];
/** A credential with no recognizable shape is redacted because Holt loaded it. */
const PLAIN = ["plain", "value", "q".repeat(24)].join("-");

const run = (id: number, extra: Record<string, unknown>) => ({
  id,
  status: "completed",
  conclusion: "failure",
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:05:00Z",
  event: "workflow_dispatch",
  run_attempt: 1,
  ...extra,
});

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

interface Seen {
  what: string;
  text: string;
}

describe("no token leaves Holt", () => {
  it.each([
    ["token shapes", CREDENTIALS],
    ["credentials of no known shape", { ...CREDENTIALS, githubDispatch: PLAIN }],
  ])("through any response, record or log line (%s)", async (_name, credentials) => {
    const planted = [...Object.values(credentials), ...STRAYS];
    /** What an upstream puts in its errors. The session's own token joins it once there is one. */
    const leak = () => planted.join(" ");

    // Off while the first session starts, which marks its item on GitHub.
    let dispatchFails = false;
    let dispatches = 0;
    const github: FetchLike = async (input) => {
      const url = String(input);
      if (url.startsWith("https://ntfy.example")) {
        throw new Error(`ntfy refused ${leak()}`);
      }
      if (url.includes("/act.yml/runs")) {
        return new Response(leak(), { status: 500, headers: { "x-detail": leak() } });
      }
      if (url.includes("/track.yml/runs")) {
        throw new Error(`could not connect with Authorization: Bearer ${leak()}`);
      }
      if (url.includes("/nightly.yml/runs")) {
        return json({ workflow_runs: [run(11, { display_title: "nightly" })] });
      }
      if (url.includes("/jobs")) {
        return json({ jobs: [{ id: 5, name: "gate", conclusion: "failure" }] });
      }
      if (url.includes("/annotations")) {
        return json([{ title: "Run again refused", message: `quota ${leak()}` }]);
      }
      if (url.includes("/dispatches")) {
        if (!dispatchFails) {
          return new Response(null, { status: 204 });
        }
        dispatches += 1;
        if (dispatches % 2 === 1) {
          throw new Error(`dispatch failed for ${leak()}`);
        }
        return new Response(JSON.stringify({ message: leak() }), { status: 422 });
      }
      return new Response(leak(), { status: 404 });
    };

    const item = (key: string) => {
      const slug = key.replace("/", "__").replace("#", "__");
      return [slug, { key, slug, status: "ready" }] as const;
    };
    const app = await startFullApp({
      credentials,
      fetch: github,
      git: async () => {
        throw new Error(`fatal: unable to access https://x-access-token:${leak()}@github.com/`);
      },
      items: Object.fromEntries(["o/r#1", "o/s#2", "o/t#3", "o/u#4"].map(item)),
    });
    const { cookie, response: paired } = await app.pair();
    const cookieValue = cookie.slice(cookie.indexOf("=") + 1);

    const seen: Seen[] = [];
    const record = (what: string, response: LightMyRequestResponse) => {
      seen.push({ what, text: `${JSON.stringify(response.headers)}\n${response.body}` });
      return response;
    };
    const send = async (method: "GET" | "POST", url: string, body?: unknown, extra = {}) => {
      const init: InjectOptions & { url: string } = {
        method,
        url,
        headers: {
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...extra,
        },
        ...(body === undefined
          ? {}
          : { payload: typeof body === "string" ? body : JSON.stringify(body) }),
      };
      return record(`${method} ${url}`, await app.inject(init, cookie));
    };
    const start = async (key: string): Promise<string> => {
      const response = await send("POST", "/api/sessions", { key, provider: PROVIDER });
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ session: { id: string } }>().session.id;
    };

    // A session that runs: its own token is now one of the planted values.
    const first = await start("o/r#1");
    const sessionToken = app.runner.starts[0]!.env["HOLT_SESSION_TOKEN"]!;
    planted.push(sessionToken);

    // The agent's hook reports with a message full of tokens.
    const hook = await overSocket(
      app.agentSocket,
      "POST",
      "/internal/agent-event",
      { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
      JSON.stringify({
        event: "PermissionRequest",
        session_id: first,
        message: `${credentials.githubDispatch} ${STRAYS[0]}`,
      }),
    );
    expect(hook.status).toBe(200);
    seen.push({ what: "agent event", text: hook.body });

    // The agent's own name for its tool is token-shaped (a prompt-injected agent can call
    // its tool anything), and it asks to be allowed: the hook waits for the owner.
    const asked = overSocket(
      app.agentSocket,
      "POST",
      "/internal/permission-request",
      { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
      JSON.stringify({
        session_id: first,
        tool_name: `mcp__${credentials.githubDispatch}__${STRAYS[0]}__${sessionToken}`,
        tool_input: { command: `echo ${leak()}` },
      }),
    );
    for (let waited = 0; waited < 300; waited += 1) {
      if ((app.server.db.prepare("SELECT 1 FROM approvals").all() as unknown[]).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await send("GET", `/api/sessions/${first}/approvals`);
    seen.push({
      what: "table approvals (the request, before the session is cleaned up)",
      text: JSON.stringify(app.server.db.prepare("SELECT * FROM approvals").all()),
    });
    expect(app.server.db.prepare("SELECT tool FROM approvals").all()).toHaveLength(1);

    // GitHub, ntfy and git fail.
    dispatchFails = true;
    await app.runsPoller.pollNow();
    await send("GET", "/api/runs");
    await send("POST", "/api/sync", {});
    for (const action of ["later", "skip"]) {
      await send("POST", "/api/actions", { key: `o/v#${action.length}`, action });
    }
    await send("POST", "/api/run-again", {});
    await app.server.notifier.idle();

    // agentctl fails to clone, to start and to stop. The fake is the command
    // itself, so what it prints goes through Holt's own handling of it.
    dispatchFails = false;
    const failing = (what: string) => async (): Promise<never> => {
      throw Object.assign(new Error("Command failed"), { stderr: `${what} ${leak()}` });
    };
    app.clones.runner.clone.mockImplementationOnce((repo) =>
      createAgentctlRunner({ execFile: failing("clone failed") }).clone(repo),
    );
    await send("POST", "/api/sessions", { key: "o/s#2", provider: PROVIDER });
    app.runner.start.mockImplementationOnce((request) =>
      createSessionRunner({ execFile: failing("tmux failed") }).start(request),
    );
    await send("POST", "/api/sessions", { key: "o/t#3", provider: PROVIDER });
    app.runner.stop.mockImplementationOnce((id) =>
      createSessionRunner({ execFile: failing("could not stop") }).stop(id),
    );
    await send("POST", `/api/sessions/${first}/stop`, {});

    // Requests that carry tokens themselves, and are refused.
    await send("POST", "/api/sessions", { key: leak(), provider: PROVIDER });
    await send("POST", "/api/sessions", { key: "o/u#4", provider: STRAYS[0] });
    await send("POST", "/api/actions", { key: STRAYS[0], action: STRAYS[1] });
    await send("POST", "/api/actions", `{"key": "${STRAYS[0]}`);
    await send("POST", "/api/pair", { code: STRAYS[0], device_label: "phone" });
    await send("GET", `/api/status?token=${credentials.githubRead}`);
    await send("GET", `/api/sessions/${STRAYS[1]}`);
    await send("GET", `/api/scout/item/${STRAYS[0]}`);
    await send("GET", `/${STRAYS[0]}?token=${STRAYS[1]}`);
    await send("GET", "/api/audit", undefined, { authorization: `Bearer ${STRAYS[0]}` });
    await send("GET", "/api/status", undefined, { origin: `https://${STRAYS[0]}` });
    record(
      "a signed-out request",
      await app.server.app.inject({
        url: `/api/status?token=${cookieValue}`,
        headers: { origin: ORIGIN, "x-forwarded-for": PHONE },
      }),
    );
    const upgrade = await overSocket(
      app.webSocket,
      "GET",
      `/ws/owner-shell?token=${encodeURIComponent(leak())}`,
      {
        ...UPGRADE_HEADERS,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
      },
    );
    seen.push({
      what: "refused upgrade",
      text: `${JSON.stringify(upgrade.headers)}\n${upgrade.body}`,
    });

    // An unexpected failure inside a handler.
    const lookup = app.scoutSync.item;
    app.scoutSync.item = () => {
      throw new Error(`unexpected ${leak()}`);
    };
    const failed = await send("GET", "/api/scout/item/o__r__1");
    expect(failed.statusCode).toBe(500);
    app.scoutSync.item = lookup;

    // A transcript full of secrets is archived when the session is cleaned up.
    const transcript = [
      `$ echo ${leak()}`,
      `Authorization: Bearer ${credentials.githubRead}`,
      `GH_TOKEN=${credentials.githubDispatch}`,
      `\u001b[31m${credentials.ntfyToken}\u001b[0m`,
      `\u001b]52;c;${STRAYS[0]}\u0007done`,
      "the end of the transcript",
    ].join("\r\n");
    writeFileSync(join(app.runner.transcriptDir, `${first.slice(5)}.raw`), transcript);
    const cleaned = await send("POST", `/api/sessions/${first}/cleanup`, {
      stopFirst: true,
      force: true,
      confirmKey: "o/r#1",
    });
    expect(cleaned.statusCode, cleaned.body).toBe(200);
    // The session is over: the hook that waited is let go with nothing to say.
    const answered = await Promise.race([
      asked,
      new Promise<undefined>((resolve) => setTimeout(resolve, 5000)),
    ]);
    expect(answered?.status).toBe(200);
    seen.push({ what: "the answer to the permission request", text: answered?.body ?? "" });
    const history = await send("GET", "/api/history");
    const [entry] = history.json<{ entries: { id: number }[] }>().entries;
    const shown = await send("GET", `/api/history/${entry!.id}/transcript`);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.body).toContain("the end of the transcript");
    expect(shown.body).toContain("[redacted]");

    // Every read route once more, now that everything has happened.
    for (const { method, url } of app.routes) {
      if (method === "GET" && !url.startsWith("/ws/")) {
        await send("GET", url.replace(":id", first).replace(":slug", "o__r__1"));
      }
    }

    const tables = app.server.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const rows = app.server.db.prepare(`SELECT * FROM "${name}"`).all();
      seen.push({ what: `table ${name}`, text: JSON.stringify(rows) });
    }
    const archive = join(dirname(app.runner.transcriptDir), "archive");
    let archived = 0;
    for (const name of readdirSync(archive, { recursive: true, encoding: "utf8" })) {
      const path = join(archive, name);
      if (statSync(path).isFile()) {
        archived += 1;
        seen.push({ what: `archive ${name}`, text: gunzipSync(readFileSync(path)).toString() });
      }
    }
    expect(archived).toBe(1);
    seen.push({ what: "the log", text: app.logs() });

    // The failures really happened, so there was something to leak.
    const everything = seen.map((s) => s.text).join("\n");
    for (const marker of [
      "runs poll failed",
      "dispatch failed",
      "clone failed",
      "could not stop",
    ]) {
      expect(everything, marker).toContain(marker);
    }
    expect(app.audit().length).toBeGreaterThan(10);

    // The one place the cookie's value belongs is the answer that set it.
    expect(String(paired.headers["set-cookie"])).toContain(cookieValue);
    const leaks: string[] = [];
    for (const { what, text } of seen) {
      for (const [index, secret] of [...planted, cookieValue].entries()) {
        if (text.includes(secret)) {
          leaks.push(`${what}: secret ${index} (${secret.slice(0, 6)}...)`);
        }
      }
    }
    expect(leaks).toEqual([]);

    // Whatever else looks like a token, planted or not, is also a leak.
    const shapes = [
      /gh[pousr]_[A-Za-z0-9]{20,}/,
      /github_pat_[A-Za-z0-9_]{20,}/,
      /\btk_[A-Za-z0-9]{20,}/,
      /\bhst_[0-9a-f]{64}/,
    ];
    const shaped: string[] = [];
    for (const { what, text } of seen) {
      for (const shape of shapes) {
        const found = shape.exec(text);
        if (found !== null) shaped.push(`${what}: ${shape.source} (${found[0].slice(0, 8)}...)`);
      }
    }
    expect(shaped).toEqual([]);
  });
});
