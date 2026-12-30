/**
 * What a person reads when they are refused: the pages of the identity rule in the browser, and
 * the chat's words when Claude has no sign-in on this server.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import { openDatabase } from "../src/db.js";
import { buildApp, type HoltApp } from "../src/http.js";
import type { IdentityRefusal } from "../src/identity/identity.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

const PEER = "100.64.0.3";
const BROWSER = { accept: "text/html,application/xhtml+xml", "x-forwarded-for": PEER };

async function refusedFor(
  reason: IdentityRefusal,
  test: (app: HoltApp) => Promise<void>,
): Promise<void> {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const logger = createLogger("info", createLogCapture().stream);
  const app = buildApp({
    db,
    logger,
    signIn: {
      publicOrigin: "https://holt.example.ts.net",
      identity: { check: () => Promise.resolve({ ok: false, reason, peer: PEER }) },
      audit: createAudit({ db, logger }),
    },
  });
  try {
    await test(app);
  } finally {
    await app.close();
    db.close();
  }
}

describe("the pages of a refused browser", () => {
  it.each([
    ["wrong_login", "This device uses another tailnet login", "tailscale_login"],
    ["routing_node", "subnet router or exit node", "tag:router"],
  ] as const)(
    "explains %s to a person and answers a program with JSON",
    async (reason, ...said) => {
      await refusedFor(reason, async (app) => {
        for (const url of ["/", "/pair", "/work/example?q=private"]) {
          const page = await app.inject({ url, headers: BROWSER });
          expect(page.statusCode).toBe(403);
          expect(page.headers["content-type"]).toContain("text/html");
          expect(page.headers["cache-control"]).toBe("no-store");
          for (const text of said) expect(page.body).toContain(text);
          // Nothing of the request, and nobody's login: the reader is not the owner.
          expect(page.body).not.toContain("q=private");
          expect(page.body).not.toContain(PEER);
          expect(page.body).not.toContain("@");
        }
        for (const request of [
          { url: "/api/status", headers: BROWSER },
          { url: "/ws/chat/example", headers: BROWSER },
          { url: "/metrics", headers: BROWSER },
          { url: "/", headers: { ...BROWSER, accept: "application/json" } },
          { url: "/", headers: { ...BROWSER, "sec-fetch-mode": "cors" } },
          { url: "/", method: "POST" as const, headers: BROWSER },
        ]) {
          const answer = await app.inject(request);
          expect(answer.statusCode).toBe(403);
          expect(answer.json()).toEqual({ error: "forbidden" });
        }
      });
    },
  );

  it.each(["no_user", "unknown_peer", "lookup_failed", "no_owner"] as const)(
    "says nothing more than forbidden for %s",
    async (reason) => {
      await refusedFor(reason, async (app) => {
        expect((await app.inject({ url: "/", headers: BROWSER })).json()).toEqual({
          error: "forbidden",
        });
      });
    },
  );
});

type Line = Record<string, unknown>;
interface Driver {
  start: (run?: object) => Promise<unknown>;
  handle: (message: object) => void;
  stop: () => Promise<void>;
}
const claude = (await import(
  pathToFileURL(fileURLToPath(new URL("../../agent-runner/chat-claude.mjs", import.meta.url))).href
)) as {
  NOT_SIGNED_IN: string;
  saysSignedOut: (text: unknown) => boolean;
  accountSignedOut: (account: unknown) => boolean;
  mapLine: (msg: object, pending: Map<string, unknown>, state?: object) => Line[] | undefined;
  createClaudeDriver: (config: object, host: object) => Driver;
};

const running: Driver[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((driver) => driver.stop()));
});

/** A `claude` that answers `initialize` with `account`, or prints `stderr` and exits with 1. */
function chat(options: { account?: object; stderr?: string }) {
  const command = join(makeTempDir(), "claude");
  writeFileSync(
    command,
    `#!/usr/bin/env node
const { account, stderr } = ${JSON.stringify(options)};
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (stderr) { process.stderr.write(stderr); process.exitCode = 1; }
else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request")
    say({ type: "control_response", response: { request_id: msg.request_id, subtype: "success", response: { account } } });
});
`,
  );
  chmodSync(command, 0o755);
  const gone = vi.fn();
  const driver = claude.createClaudeDriver(
    { mode: "draft", general: true, permission: "edit", command, args: [], env: {} },
    { brokered: false, emit: () => undefined, gone },
  );
  running.push(driver);
  return { driver, gone };
}

describe("Claude without a sign-in", () => {
  const signedOut = { tokenSource: "none", apiProvider: "firstParty" };

  it("tells how to sign in as the agent", () => {
    expect(claude.NOT_SIGNED_IN).toContain("not signed in on this server");
    expect(claude.NOT_SIGNED_IN).toContain("`sudo -u agent -i`, then `claude auth login`");
  });

  // As Claude Code 2.1.358 prints them.
  it.each([
    ["Not logged in · Please run /login", "authentication_failed"],
    ["Invalid API key · Fix external API key", "authentication_failed"],
    ["Something new", "authentication_failed"],
    ["Invalid API key · sk-ant-secret", undefined],
  ])("replaces %j of a failed turn", (result, error) => {
    const state = {};
    const text = [{ type: "text", text: result }];
    if (error !== undefined) {
      const assistant = { type: "assistant", error, message: { content: text } };
      expect(claude.mapLine(assistant, new Map(), state)).toEqual([]);
    }
    const failed = { type: "result", is_error: true, terminal_reason: "api_error", result };
    const events = claude.mapLine(failed, new Map(), state) ?? [];
    expect(events[0]).toEqual({ type: "error", message: claude.NOT_SIGNED_IN });
    expect(JSON.stringify(events)).not.toContain("sk-ant");
    // The next failure is told for what it is.
    const other = { type: "result", is_error: true, result: "Overloaded" };
    expect(claude.mapLine(other, new Map(), state)?.[0]).toEqual({
      type: "error",
      message: "Overloaded",
    });
  });

  it("leaves other errors, and an answer that only speaks of signing in, alone", () => {
    expect(claude.saysSignedOut("You are not logged into any GitHub hosts")).toBe(false);
    expect(claude.saysSignedOut("API Error: 529 Overloaded")).toBe(false);
    const said = "Please run /login";
    const message = { content: [{ type: "text", text: said }] };
    expect(claude.mapLine({ type: "assistant", message }, new Map())).toEqual([
      { type: "assistant_text", text: said },
    ]);
    const done = { type: "result", subtype: "success", is_error: false, result: said };
    expect(claude.mapLine(done, new Map())?.some((event) => event["type"] === "error")).toBe(false);
  });

  it("knows an API key, another cloud and an older CLI from no sign-in", () => {
    expect(claude.accountSignedOut(signedOut)).toBe(true);
    expect(claude.accountSignedOut({ ...signedOut, apiKeySource: "ANTHROPIC_API_KEY" })).toBe(
      false,
    );
    expect(claude.accountSignedOut({ ...signedOut, apiProvider: "bedrock" })).toBe(false);
    expect(claude.accountSignedOut({ tokenSource: "claude.ai" })).toBe(false);
    expect(claude.accountSignedOut(undefined)).toBe(false);
  });

  it("refuses a switch to Claude, also with a conversation to resume", async () => {
    for (const run of [{}, { resume: "sess-fake-1" }]) {
      const r = chat({ account: signedOut });
      await expect(r.driver.start(run)).rejects.toThrow(claude.NOT_SIGNED_IN);
      expect(r.gone).not.toHaveBeenCalled();
    }
    await expect(chat({ account: { tokenSource: "claude.ai" } }).driver.start()).resolves.toEqual({
      resumed: false,
    });
  });

  it("repeats nothing of the stderr of a CLI that ends for want of a sign-in", async () => {
    const stderr = "Invalid API key sk-ant-secret";
    await expect(chat({ stderr }).driver.start()).rejects.toThrow(new Error(claude.NOT_SIGNED_IN));
    const r = chat({ stderr });
    await r.driver.start({ announce: true });
    await vi.waitFor(() => {
      expect(r.gone).toHaveBeenCalledWith({ code: 1, message: claude.NOT_SIGNED_IN });
    });
  });
});
