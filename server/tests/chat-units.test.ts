import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHAT_MAX_STORED_EVENTS, type ChatEvent } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/logger.js";
import { createAudit } from "../src/audit.js";
import { createChatLauncher, LineSplitter } from "../src/chat/process.js";
import { clean, parseRunnerLine, sanitizeEvent, scrub } from "../src/chat/sanitize.js";
import { CHAT_REPLAY_MAX_BYTES, ChatService } from "../src/chat/service.js";
import { ChatStore } from "../src/chat/store.js";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { FakeChatLauncher } from "./chat-helpers.js";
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
    // A request the agent withdrew is not an event of the chat: it has its own kind.
    expect(parseRunnerLine('{"type":"permission_cancelled","id":"r1"}')).toEqual({
      kind: "cancelled",
      id: "r1",
    });
    expect(parseRunnerLine('{"type":"permission_cancelled"}')).toEqual({
      kind: "unknown",
      type: "permission_cancelled",
    });
  });
});

describe("the store", () => {
  it("numbers events from 1 per session and keeps the newest 5000", () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    for (const id of ["holt-00000001", "holt-00000002"]) {
      db.prepare(
        "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by) VALUES (?, 'o/r#1', 's', ?, 'draft', 'p', ?, 'running', ?, '/b', 't', 'o')",
      ).run(id, `o/${id}`, id, `/d/${id}`);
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
  say({ type: "assistant", message: { content: [{ type: "text", text: "echo " + m.message.content + " upd=" + (process.env.DISABLE_AUTOUPDATER ?? "") }] } });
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
      dir: "/srv/agent/oss-contrib/o__r",
      mode: "pair",
      permission: "edit",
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
      "/srv/agent/oss-contrib/o__r",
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
    expect(events).toContainEqual({ type: "assistant_text", text: "echo ping upd=1" });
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

it("starts a private document run with --temporary and keeps none of its output in errors", async () => {
  const launched: string[][] = [];
  const launcher = createChatLauncher({
    spawn: (file, args) => {
      launched.push([file, ...args]);
      return spawn(
        process.execPath,
        [
          "-e",
          `process.stdin.resume(); console.error("Fictional private stderr"); console.log(JSON.stringify({type: "error", message: "Fictional private message"})); setInterval(() => {}, 1000)`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    },
  });
  const child = launcher.launch({
    id: "holt-00000002",
    dir: null,
    config: { mode: "document", command: "claude", args: [], env: {} },
  });
  // No folder: the broker makes an empty temporary one. The argv names no document.
  expect(launched).toEqual([
    [
      "/usr/bin/sudo",
      "-n",
      "-u",
      "agent",
      "/usr/local/libexec/holt/agentctl",
      "chat-start",
      "holt-00000002",
      "--temporary",
    ],
  ]);
  // A chat with no pick in a project's folder says so to the broker.
  const general = launcher.launch({
    id: "holt-00000003",
    dir: "/srv/agent/oss-contrib/copy-0a1b2c3d",
    general: true,
    config: { mode: "draft", command: "claude", args: [], env: {} },
  });
  expect(launched[1]!.slice(5)).toEqual([
    "chat-start",
    "holt-00000003",
    "/srv/agent/oss-contrib/copy-0a1b2c3d",
    "--general",
  ]);
  await general.stop();
  await expect(child.ready).rejects.toThrow(/^chat runner failed$/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(child.stderrTail()).toBe("");
  await child.stop();
}, 12_000);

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

describe("the service under failure", () => {
  const ID = "holt-0b0b0b0b";

  function setup(options: { logger?: { warn: (fields: object, message: string) => void } } = {}) {
    const db = openDatabase(makeTempDir());
    migrate(db);
    db.prepare(
      `INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by, kind) VALUES ('${ID}', 'o/r#1', 's', 'o/r', 'pair', 'p', '${ID}', 'running', '/d', '/b', 't', 'o', 'chat')`,
    ).run();
    const launcher = new FakeChatLauncher();
    const host = { attached: 0, detached: 0 };
    const service = new ChatService({
      db,
      launcher,
      audit: createAudit({ db, logger: createLogger("error") }),
      sessions: {
        get: (id) => ({ id, kind: "chat", status: "running" }) as never,
        attachViewer: () => {
          host.attached += 1;
          return Promise.resolve({ ok: true as const, session: { id: ID } as never });
        },
        detachViewer: () => {
          host.detached += 1;
        },
      },
      ...options,
    });
    const start = async (): Promise<void> => {
      await service.start({
        id: ID,
        dir: "/d",
        mode: "pair",
        permission: "edit",
        command: "claude",
        args: [],
        env: {},
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { db, launcher, host, service, start, store: new ChatStore(db) };
  }

  const open = (service: ChatService, sink: FakeSink) =>
    service.open({ sessionId: ID, sink, deviceLabel: "p", peer: "x" });

  it("replays only the newest events that fit the byte budget, in ascending order", async () => {
    const { service, start, store, launcher } = setup();
    await start();
    // About 4 MiB of history, far over the 2 MiB budget.
    for (let n = 0; n < 200; n += 1) {
      store.append(ID, {
        type: "assistant_text",
        text: `${String(n).padStart(4, "0")}${"x".repeat(20_000)}`,
      });
    }
    const total = service.events(ID).length;
    const sink = new FakeSink();
    const opened = await open(service, sink);
    expect(opened.ok).toBe(true);
    const frame = sink.frames[0];
    if (frame?.kind !== "text") throw new Error("no replay frame");
    const replay = frame.json as { events: { seq: number }[]; truncated?: boolean };
    expect(JSON.stringify(frame.json).length).toBeLessThanOrEqual(CHAT_REPLAY_MAX_BYTES);
    expect(replay.truncated).toBe(true);
    expect(replay.events.length).toBeGreaterThan(10);
    expect(replay.events.length).toBeLessThan(total);
    const seqs = replay.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // The newest suffix, with no gap.
    expect(seqs.at(-1)).toBe(total);
    expect(seqs.at(-1)! - seqs[0]! + 1).toBe(seqs.length);
    // A live event after the replay is sent once, with the next number.
    launcher.last.say({ type: "assistant_text", text: "live" });
    const live = sink.frames.at(-1);
    expect(live?.kind === "text" && (live.json as { event: { seq: number } }).event.seq).toBe(
      total + 1,
    );
  });

  it("always replays the newest event, and says nothing of a cut when nothing was cut", async () => {
    const { service, start, store } = setup();
    await start();
    const small = new FakeSink();
    await open(service, small);
    const first = small.frames[0];
    expect(first?.kind === "text" && "truncated" in first.json).toBe(false);

    store.append(ID, {
      type: "tool_use",
      id: "big",
      name: "Edit",
      input_summary: "",
      diff: "y".repeat(3 * 1024 * 1024),
    });
    const big = new FakeSink();
    await open(service, big);
    const frame = big.frames[0];
    if (frame?.kind !== "text") throw new Error("no replay frame");
    const replay = frame.json as { events: { event: { type: string } }[]; truncated?: boolean };
    expect(replay.events.map((e) => e.event.type)).toEqual(["tool_use"]);
    expect(replay.truncated).toBe(true);
  });

  it("leaks neither the sink nor the viewer when the replay cannot be sent", async () => {
    const { service, start, host, launcher } = setup();
    await start();
    const broken = new FakeSink();
    broken.sendText = () => {
      throw new Error("socket is gone");
    };
    const outcome = await open(service, broken);
    expect(outcome).toMatchObject({ ok: false, reason: "replay failed" });
    expect(host.detached).toBe(host.attached);
    expect(service.totalViewers()).toBe(0);
    // The next viewer joins and gets every live event once, none twice.
    const sink = new FakeSink();
    const joined = await open(service, sink);
    expect(joined.ok).toBe(true);
    launcher.last.say({ type: "assistant_text", text: "after" });
    expect(sink.script).toEqual(["replay", "event"]);
    expect(service.totalViewers()).toBe(1);
  });

  it("does not crash, and keeps the chat going, when the store cannot append", async () => {
    const warnings: { fields: Record<string, unknown>; message: string }[] = [];
    const { service, start, launcher } = setup({
      logger: {
        warn: (fields, message) => {
          warnings.push({ fields: fields as Record<string, unknown>, message });
        },
      },
    });
    await start();
    const sink = new FakeSink();
    await open(service, sink);
    const secret = "payload-that-must-not-be-logged";
    const append = vi.spyOn(ChatStore.prototype, "append").mockImplementation(() => {
      throw Object.assign(new Error(`database is locked ${ghp}`), { code: "SQLITE_BUSY" });
    });
    try {
      expect(() => {
        launcher.last.say({ type: "assistant_text", text: secret });
        launcher.last.say({ type: "result", duration_ms: 1, num_turns: 1 });
        launcher.last.exit(1);
      }).not.toThrow();
    } finally {
      append.mockRestore();
    }
    expect(warnings.length).toBeGreaterThan(0);
    const logged = JSON.stringify(warnings);
    expect(logged).toContain("SQLITE_BUSY");
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("ghp_");
    // The event was lost, but the chat is not stuck: a result still ended the turn.
    expect(service.status(ID).state).toBe("dead");
  });

  it("does not throw out of the viewer's message handler when the store fails", async () => {
    const { service, start } = setup();
    await start();
    const sink = new FakeSink();
    const opened = await open(service, sink);
    if (!opened.ok) throw new Error("not opened");
    const append = vi.spyOn(ChatStore.prototype, "append").mockImplementation(() => {
      throw new Error("disk is full");
    });
    try {
      expect(() => {
        opened.viewer.message({ type: "user_message", text: "hello" });
      }).not.toThrow();
    } finally {
      append.mockRestore();
    }
  });

  it("guards the launcher's handlers too, so a throwing one reaches nobody", async () => {
    const launcher = createChatLauncher({
      spawn: () =>
        spawn(
          process.execPath,
          [
            "-e",
            `console.log(JSON.stringify({type:"status",state:"idle"})); process.stdin.resume()`,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        ),
    });
    const child = launcher.launch({
      id: ID,
      dir: "/d",
      config: { mode: "draft", command: "claude", args: [], env: {} },
    });
    const seen: string[] = [];
    child.onLine(() => {
      throw new Error("boom");
    });
    child.onLine((line) => {
      seen.push(line);
    });
    await child.ready;
    expect(seen).toHaveLength(1);
    await child.stop();
  });
});

describe("what claude says on standard error when it fails", () => {
  const ID = "holt-0c0c0c0c";

  function failingClaude(): string {
    const dir = makeTempDir();
    const path = join(dir, "claude");
    writeFileSync(
      path,
      `#!/usr/bin/env node
process.stdin.once("data", () => {
  console.error("Error: not logged in, run /login first");
  console.error("token " + ${JSON.stringify(ghp)} + " was rejected");
  process.exit(3);
});
`,
    );
    chmodSync(path, 0o755);
    return path;
  }

  it("forwards a short tail with the exit status and still redacts a secret in it", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    db.prepare(
      `INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by, kind) VALUES ('${ID}', 'o/r#1', 's', 'o/r', 'pair', 'p', '${ID}', 'running', '/d', '/b', 't', 'o', 'chat')`,
    ).run();
    const service = new ChatService({
      db,
      launcher: createChatLauncher({
        spawn: () =>
          spawn(process.execPath, [RUNNER], {
            stdio: ["pipe", "pipe", "pipe"],
            cwd: makeTempDir(),
          }),
      }),
      audit: createAudit({ db, logger: createLogger("error") }),
      sessions: {
        get: (id) => ({ id, kind: "chat", status: "running" }) as never,
        attachViewer: () => Promise.resolve({ ok: true, session: { id: ID } as never }),
        detachViewer: () => undefined,
      },
    });
    await service.start({
      id: ID,
      dir: "/d",
      mode: "pair",
      permission: "edit",
      command: failingClaude(),
      args: [],
      env: {},
    });
    const sink = new FakeSink();
    const opened = await service.open({ sessionId: ID, sink, deviceLabel: "p", peer: "x" });
    if (!opened.ok) throw new Error("not opened");
    opened.viewer.message({ type: "user_message", text: "hi" });
    for (let n = 0; n < 400 && !service.events(ID).some((e) => e.event.type === "error"); n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const error = service.events(ID).find((e) => e.event.type === "error")?.event;
    if (error?.type !== "error") throw new Error("no error event");
    expect(error.message).toContain("exited with status 3");
    expect(error.message).toContain("not logged in");
    expect(error.message).not.toContain("\n");
    expect(error.message).not.toContain("ghp_");
    // Neither SQLite nor the socket ever held the token.
    const rows = JSON.stringify(db.prepare("SELECT payload FROM chat_events").all());
    expect(rows).not.toContain("ghp_");
    expect(JSON.stringify(sink.frames)).not.toContain("ghp_");
    expect(JSON.stringify(sink.frames)).toContain("not logged in");
    await service.stop(ID);
  }, 15_000);

  it("keeps at most a short tail and drops the cut word, so no part of a token is left", async () => {
    const { compactTail } = (await import(pathToFileURL(RUNNER).href)) as {
      compactTail: (text: string, cut?: boolean) => string;
    };
    expect(compactTail("a\n  b\t\tc \u0007é")).toBe("a b c ??");
    expect(compactTail("artial_token_tail next line", true)).toBe("next line");
    expect(compactTail("whole words", false)).toBe("whole words");
  });
});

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
