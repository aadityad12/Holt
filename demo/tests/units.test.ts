import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScriptedChatLauncher, type ScriptBook } from "../src/chat-runner.js";
import { createClock, offsetMs, resolveTimes } from "../src/clock.js";
import { userProblem } from "../src/demo.js";
import { loadSeed, SEED_DIR } from "../src/seed.js";

describe("relative times", () => {
  it("reads the past, the future and now", () => {
    expect(offsetMs("2d 3h")).toBe(-(2 * 24 + 3) * 3_600_000);
    expect(offsetMs("in 45m")).toBe(45 * 60_000);
    expect(offsetMs("now")).toBe(0);
  });

  it("refuses anything else", () => {
    for (const text of ["", "yesterday", "2 days", "-3h", "3h ago"]) {
      expect(() => offsetMs(text), text).toThrow(/not a relative time/);
    }
  });

  it("turns @-strings of loose data into times, and leaves the rest", () => {
    const clock = createClock(Date.UTC(2027, 0, 10, 12));
    expect(resolveTimes({ at: "@1d", list: ["@in 2h", "plain"], n: 3 }, clock)).toEqual({
      at: "2027-01-09T12:00:00.000Z",
      list: ["2027-01-10T14:00:00.000Z", "plain"],
      n: 3,
    });
  });
});

describe("who may run the demo", () => {
  it("refuses root and Holt's own users", () => {
    expect(userProblem({ uid: 0, username: "someone" })).toMatch(/does not run as/);
    expect(userProblem({ uid: 990, username: "holt" })).toMatch(/does not run as holt/);
    expect(userProblem({ uid: 991, username: "agent" })).toMatch(/does not run as agent/);
  });

  it("lets anyone else run it", () => {
    expect(userProblem({ uid: 1000, username: "robin" })).toBeUndefined();
  });
});

describe("the seed", () => {
  it("loads", () => {
    const seed = loadSeed();
    expect(seed.chats.some((chat) => chat.state === "live")).toBe(true);
    expect(seed.picks.group.map((group) => group.id)).toContain("ready");
  });

  it("names the file and the field of a mistake", () => {
    const dir = mkdtempSync(join(tmpdir(), "holt-demo-seed-"));
    cpSync(SEED_DIR, dir, { recursive: true });
    writeFileSync(join(dir, "projects.toml"), '[[project]]\nname = "x"\ncreated = "last week"\n');
    try {
      expect(() => loadSeed(dir)).toThrow(/projects\.toml is not right:\n {2}project\.0\.created/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the scripted runner", () => {
  const book: ScriptBook = {
    document: () => '{"answer":"scripted"}',
    opening: () => undefined,
    reply: () => [{ say: "Demo answer here." }],
  };

  it("streams a scripted answer through the runner's own lines", async () => {
    const process = new ScriptedChatLauncher(book, { stepMs: 1, chunkMs: 1 }).launch({
      id: "holt-0a1b2c3d",
      dir: null,
      config: { mode: "draft", command: "claude", args: [], env: {}, permission: "edit" },
    });
    const lines: Record<string, unknown>[] = [];
    process.onLine((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(lines.slice(0, 2)).toEqual([
      { type: "permission_applied", level: "edit", queued: false },
      { type: "status", state: "idle" },
    ]);
    process.write({ type: "user_message", text: "hello" });
    await expect.poll(() => lines.at(-1)).toEqual({ type: "status", state: "idle" });
    const types = lines.slice(2).map((line) => line["type"]);
    expect(types).toEqual([
      "status",
      "assistant_delta",
      "assistant_delta",
      "assistant_delta",
      "assistant_text",
      "result",
      "status",
    ]);
    expect(lines.find((line) => line["type"] === "assistant_text")).toMatchObject({
      text: "Demo answer here.",
    });
  });

  it("answers a document run once and ends, as the real runner does", async () => {
    const process = new ScriptedChatLauncher(book).launch({
      id: "holt-0a1b2c3e",
      dir: null,
      config: {
        mode: "document",
        command: "claude",
        args: ["--model", "claude-haiku-5-5"],
        env: {},
      },
    });
    const lines: Record<string, unknown>[] = [];
    process.onLine((line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const exited = new Promise((resolve) => process.onExit(resolve));
    process.write({ type: "document_request", instruction: "x", files: [] });
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(lines.map((line) => line["type"]).slice(-3)).toEqual([
      "document_usage",
      "document_result",
      "document_cleaned",
    ]);
  });
});
