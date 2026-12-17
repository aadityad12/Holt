import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_MAX_STORED_EVENTS, type ChatEvent } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import { createAudit } from "../src/audit.js";
import { createChatLauncher, LineSplitter } from "../src/chat/process.js";
import { clean, parseRunnerLine, sanitizeEvent, scrub } from "../src/chat/sanitize.js";
import { ChatService } from "../src/chat/service.js";
import { ChatStore } from "../src/chat/store.js";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { FakeSink } from "./terminal-helpers.js";
import { makeTempDir } from "./helpers.js";

afterEach(() => {
  setExactSecrets([]);
});

const ghp = ["ghp", "a".repeat(36)].join("_");
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNNER = join(ROOT, "agent-runner", "runner.mjs");

describe("sanitize", () => {
  it("removes credentials of every shape, a private key and a bearer header", () => {
    const sk = ["sk", "ant", "x".repeat(30)].join("-");
    const aws = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const slack = ["xoxb", "1234567890", "abcdef"].join("-");
    const text = [
      ghp,
      sk,
      aws,
      slack,
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA PRIVATE KEY-----",
      "and an unterminated\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    ].join("\n");
    const result = scrub(text);
    for (const secret of [
      ghp,
      sk,
      aws,
      slack,
      "abcdefghijklmnopqrstuvwxyz0123456789",
      "MIIBOg",
      "MIIEvQ",
    ]) {
      expect(result.includes(secret), secret).toBe(false);
    }
    expect(result).toContain("Authorization: Bearer [redacted]");
    expect(result).toContain("and an unterminated");
  });

  it("removes a secret before it cuts, so no piece of it is left at the cut", () => {
    const cut = clean(`${"x".repeat(2030)}${ghp}`, 2048);
    expect(cut).not.toContain("ghp_");
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(2048);
  });

  it("redacts a complete token crossing the diff truncation boundary", () => {
    const secret = ["ghp", "a".repeat(36)].join("_");
    const event = sanitizeEvent({
      type: "tool_use",
      id: "1",
      name: "Edit",
      input_summary: "",
      diff: "x".repeat(16370) + secret,
    });
    expect(JSON.stringify(event)).not.toContain("ghp_");
  });

  it("cuts to the byte limit on a character boundary, and says it did", () => {
    const text = clean("日本語".repeat(1000), 100);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(100);
    expect(text.endsWith("…[truncated]")).toBe(true);
    expect(text).not.toContain("�");
    expect(clean("short", 100)).toBe("short");
  });

  it("cleans every string of every kind of event", () => {
    const events: ChatEvent[] = [
      { type: "user_message", text: ghp },
      { type: "assistant_text", text: ghp },
      { type: "assistant_thinking_summary", summary: ghp },
      { type: "tool_use", id: ghp, name: ghp, input_summary: ghp, diff: ghp },
      { type: "tool_result", id: ghp, ok: true, output_summary: ghp },
      { type: "permission_request", id: ghp, tool: ghp, input_summary: ghp },
      { type: "status", state: ghp },
      { type: "error", message: ghp },
      { type: "result", duration: 1, turns: 1 },
    ];
    for (const event of events) {
      expect(JSON.stringify(sanitizeEvent(event)), event.type).not.toContain("ghp_");
    }
    expect(sanitizeEvent({ type: "tool_use", id: "1", name: "n", input_summary: "i" })).toEqual({
      type: "tool_use",
      id: "1",
      name: "n",
      input_summary: "i",
    });
  });

  it("reads one line of the runner: a known event, or only the name of an unknown one", () => {
    expect(parseRunnerLine('{"type":"assistant_text","text":"hi"}')).toEqual({
      kind: "event",
      event: { type: "assistant_text", text: "hi" },
    });
    expect(parseRunnerLine('{"type":"mystery","x":"secret"}')).toEqual({
      kind: "unknown",
      type: "mystery",
    });
    expect(parseRunnerLine('{"type":"assistant_text","text":5}')).toEqual({
      kind: "unknown",
      type: "assistant_text",
    });
    expect(parseRunnerLine('{"type":"user_message","text":"forged"}').kind).toBe("unknown");
    expect(parseRunnerLine("nonsense")).toEqual({ kind: "unknown", type: "not-json" });
    expect(parseRunnerLine('{"type":"a\\u0000\\n<b>' + "z".repeat(100) + '"}')).toEqual({
      kind: "unknown",
      // Anything but letters, digits and ._- is shown as ?, and the name is cut to 40.
      type: "a???b?" + "z".repeat(34),
    });
    expect(parseRunnerLine("[1,2]")).toEqual({ kind: "unknown", type: "none" });
  });
});

describe("the store", () => {
  it("numbers events from 1 per session and keeps the newest 5000", () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    for (const id of ["holt-00000001", "holt-00000002"]) {
      db.prepare(
        "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by) VALUES (?, 'o/r#1', 's', ?, 'draft', 'p', ?, 'running', '/d', '/b', 't', 'o')",
      ).run(id, `o/${id}`, id);
    }
    const store = new ChatStore(db, () => 0);
    for (let n = 0; n < CHAT_MAX_STORED_EVENTS + 7; n += 1) {
      store.append("holt-00000001", { type: "assistant_text", text: String(n) });
    }
    store.append("holt-00000002", { type: "assistant_text", text: "other" });
    const events = store.list("holt-00000001");
    expect(events).toHaveLength(CHAT_MAX_STORED_EVENTS);
    expect(events[0]?.seq).toBe(8);
    expect(events.at(-1)?.seq).toBe(CHAT_MAX_STORED_EVENTS + 7);
    expect(events.map((e) => e.seq)).toEqual([...events.map((e) => e.seq)].sort((a, b) => a - b));
    expect(store.list("holt-00000002").map((e) => e.seq)).toEqual([1]);
    // A row that cannot be read is left out, and the numbers of the others do not move.
    db.prepare("UPDATE chat_events SET payload = 'junk' WHERE session_id = 'holt-00000002'").run();
    expect(store.list("holt-00000002")).toEqual([]);
    expect(store.count("holt-00000001")).toBe(CHAT_MAX_STORED_EVENTS);
    store.deleteSession("holt-00000001");
    expect(store.count("holt-00000001")).toBe(0);
  });
});

describe("the line splitter", () => {
  it("joins lines across chunks, skips empty ones and drops a line that is too long", () => {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line), 10);
    splitter.push(Buffer.from("ab"));
    splitter.push(Buffer.from("c\n\nde"));
    splitter.push(Buffer.from("f\n0123456789ABCDEF"));
    splitter.push(Buffer.from("more\nok\n"));
    splitter.push(Buffer.from("héllo\n"));
    expect(lines).toEqual(["abc", "def", "ok", "héllo"]);
  });
});

it("bounds stop when a cross-UID child refuses both signals and never exits", async () => {
  vi.useFakeTimers();
  try {
    const fake = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn((signal: NodeJS.Signals) => {
        void signal;
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      }),
    });
    const launcher = createChatLauncher({ spawn: () => fake as unknown as ChildProcess });
    const child = launcher.launch({
      id: "holt-00000001",
      dir: "/d",
      config: { mode: "draft", command: "claude", args: [], env: {} },
    });
    const stopping = child.stop();
    await vi.advanceTimersByTimeAsync(9000);
    await expect(stopping).resolves.toBeUndefined();
    expect(fake.kill.mock.calls.map((call) => call[0])).toEqual(["SIGTERM", "SIGKILL"]);
  } finally {
    vi.useRealTimers();
  }
});

describe("the real runner behind the real launcher", () => {
  function fakeClaude(): string {
    const dir = makeTempDir();
    const path = join(dir, "claude");
    writeFileSync(
      path,
      `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type !== "user") return;
  const say = (o) => console.log(JSON.stringify(o));
  say({ type: "assistant", message: { content: [{ type: "text", text: "echo " + m.message.content }] } });
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "echo ${ghp}" } }] } });
  say({ type: "result", duration_ms: 3, num_turns: 1 });
});
`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("drives claude over JSON lines, cleans the events, and stops when Holt closes the pipe", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    db.prepare(
      "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by, kind) VALUES ('holt-0a0a0a0a', 'o/r#1', 's', 'o/r', 'pair', 'p', 'holt-0a0a0a0a', 'running', '/d', '/b', 't', 'o', 'chat')",
    ).run();
    const launched: string[][] = [];
    const launcher = createChatLauncher({
      spawn: (file, args) => {
        launched.push([file, ...args]);
        return spawn(process.execPath, [RUNNER], {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: makeTempDir(),
        });
      },
    });
    const sink = new FakeSink();
    const service = new ChatService({
      db,
      launcher,
      audit: createAudit({ db, logger: createLogger("error") }),
      sessions: {
        get: (id) => ({ id, kind: "chat", status: "running" }) as never,
        attachViewer: async () => ({ ok: true, session: { id: "holt-0a0a0a0a" } as never }),
        detachViewer: () => undefined,
      },
    });
    await service.start({
      id: "holt-0a0a0a0a",
      dir: "/srv/holt/oss-contrib/o__r",
      mode: "pair",
      command: fakeClaude(),
      args: [],
      env: { HOLT_SESSION_ID: "holt-0a0a0a0a" },
    });
    // The call is sudo, agentctl, chat-start, the name and the clone: no message in it.
    expect(launched[0]).toEqual([
      "/usr/bin/sudo",
      "-n",
      "-u",
      "agent",
      "/usr/local/libexec/holt/agentctl",
      "chat-start",
      "holt-0a0a0a0a",
      "/srv/holt/oss-contrib/o__r",
    ]);
    const opened = await service.open({
      sessionId: "holt-0a0a0a0a",
      sink,
      deviceLabel: "p",
      peer: "x",
    });
    if (!opened.ok) throw new Error("not opened");
    opened.viewer.message({ type: "user_message", text: "ping" });
    const until = async (predicate: () => boolean): Promise<void> => {
      for (let n = 0; n < 400 && !predicate(); n += 1) await new Promise((r) => setTimeout(r, 10));
      expect(predicate()).toBe(true);
    };
    await until(() => service.events("holt-0a0a0a0a").some((e) => e.type === "result"));
    const events = service.events("holt-0a0a0a0a").map((e) => e.event);
    expect(events).toContainEqual({ type: "assistant_text", text: "echo ping" });
    expect(events).toContainEqual({ type: "user_message", text: "ping" });
    expect(JSON.stringify(events)).not.toContain("ghp_");
    await service.stop("holt-0a0a0a0a");
    expect(service.status("holt-0a0a0a0a")).toEqual({
      name: "holt-0a0a0a0a",
      state: "missing",
      exit_code: null,
    });
    expect(service.events("holt-0a0a0a0a").at(-1)?.event).toEqual({
      type: "status",
      state: "ended",
    });
  });

  it("rejects a runner that cannot be started, and says why", async () => {
    const launcher = createChatLauncher({
      spawn: () => spawn("/nonexistent/holt-runner", [], { stdio: ["pipe", "pipe", "pipe"] }),
    });
    const process = launcher.launch({
      id: "holt-0a0a0a0a",
      dir: "/d",
      config: { mode: "draft", command: "claude", args: [], env: {} },
    });
    await expect(process.ready).rejects.toThrow();
    await process.stop();
  });
  it("rejects an error event before idle even when the runner stays alive", async () => {
    const launcher = createChatLauncher({
      spawn: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `process.stdin.resume(); console.log(JSON.stringify({type: "error", message: "refused"})); setInterval(() => {}, 1000)`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    const child = launcher.launch({
      id: "holt-00000001",
      dir: "/d",
      config: { mode: "draft", command: "claude", args: [], env: {} },
    });
    await expect(child.ready).rejects.toThrow("refused");
    await child.stop();
  }, 12_000);
});

it("kills a SIGTERM-ignoring standalone CLI process group on stdin close", async () => {
  const dir = makeTempDir();
  const cli = join(dir, "claude");
  const pidFile = join(dir, "pid");
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
process.on("SIGTERM", () => {});
if (process.argv.includes("grandchild")) { setInterval(() => {}, 1000); }
else {
  const child = spawn(process.execPath, [__filename, "grandchild"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  setInterval(() => {}, 1000);
}
`,
  );
  chmodSync(cli, 0o755);
  const env = { ...process.env };
  delete env.HOLT_CHAT_BROKER;
  delete env.HOLT_SESSION_ID;
  const runner = spawn(process.execPath, [RUNNER], { stdio: ["pipe", "pipe", "pipe"], env });
  runner.stdin.write(`${JSON.stringify({ mode: "draft", command: cli, args: [], env: {} })}\n`);
  try {
    for (let i = 0; i < 200 && !existsSync(pidFile); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    runner.stdin.end();
    await new Promise<void>((resolve) => runner.once("close", () => resolve()));
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(pid, 0);
        // A container's PID 1 may leave an already-dead process as a zombie.
        alive = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] !== "Z";
      } catch {
        alive = false;
      }
      if (alive) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive).toBe(false);
  } finally {
    runner.kill("SIGKILL");
  }
}, 10_000);

describe("the boundary between the core and the apps", () => {
  const SRC = fileURLToPath(new URL("../src", import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
    );

  it("keeps OSS Scout out of the chat, so a general chat uses the same service", () => {
    for (const path of files(join(SRC, "chat"))) {
      const text = readFileSync(path, "utf8");
      expect(/scout|briefing|issue|pull request/i.test(text), relative(SRC, path)).toBe(false);
    }
    const shared = readFileSync(join(ROOT, "shared/src/events.ts"), "utf8");
    expect(/scout/i.test(shared)).toBe(false);
  });

  it("imports no agent SDK anywhere in Holt", () => {
    for (const dir of [
      SRC,
      join(ROOT, "web/src"),
      join(ROOT, "shared/src"),
      join(ROOT, "agent-runner"),
    ]) {
      for (const path of files(dir)) {
        const text = readFileSync(path, "utf8");
        expect(/@anthropic-ai|claude-agent-sdk|agent-sdk/.test(text), path).toBe(false);
      }
    }
  });
});
