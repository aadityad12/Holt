/**
 * The runner's Codex driver against a fake `codex app-server` and a fake guard, and the runner's
 * switch between a fake claude and that fake codex. The real CLIs are not run.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ORDINARY_WORK, OWNERS_TO_DECIDE } from "./fixtures/agent-commands.js";
import { makeTempDir } from "./helpers.js";

const AGENT_RUNNER = fileURLToPath(new URL("../../agent-runner", import.meta.url));

type Line = Record<string, unknown>;
interface Driver {
  start: (run?: object) => Promise<{ resumed: boolean }>;
  handle: (message: object) => void;
  stop: () => Promise<void>;
  setPermission: (level: string) => { level: string; queued: boolean };
}
interface CodexModule {
  createCodexDriver: (config: object, host: object, paths?: object) => Driver;
  APP_SERVER_ARGS: string[];
  HOOK_COMMAND: string;
  codexHomeProblem: (home: string) => string | undefined;
  requirementsProblem: (requirements: unknown, hooks: unknown, hook: string) => string | undefined;
  readableCommand: (command: string) => string;
}

const load = (file: string) => import(pathToFileURL(join(AGENT_RUNNER, file)).href);
const codex = {
  ...(await load("chat-codex.mjs")),
  ...(await load("chat-codex-rules.mjs")),
} as CodexModule;

const readable = (command: string) =>
  codex.readableCommand(`/bin/bash -c '${command.replaceAll("'", `'"'"'`)}'`);

const executable = (path: string, content: string) => {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
};

const fakeGuard = (dir: string) =>
  executable(
    join(dir, "run-guard"),
    `#!/bin/sh
if grep -q 'git push'; then echo 'Blocked by the test guard' >&2; exit 2; fi
`,
  );

interface Scenario {
  account?: "chatgpt" | "apiKey" | "none";
  writesOutside?: boolean;
  requirements?: "none";
  approvalPolicy?: string;
}

/** A `codex app-server` that records what it is told; the words of a turn pick what it does. */
function fakeCodex(dir: string, hook: string, scenario: Scenario = {}): string {
  return executable(
    join(dir, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const scenario = ${JSON.stringify(scenario)};
const log = ${JSON.stringify(join(dir, "codex.log"))};
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const notify = (method, params) => say({ method, params: { threadId: "thread-fake1", ...params } });
const end = () => notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
let asked;
let commands = [];
const ask = () => {
  asked = { id: "item-1", type: "commandExecution", command: "/bin/bash -c '" + commands.shift().replaceAll("'", "'\\"'\\"'") + "'", cwd: process.cwd() };
  notify("item/started", { item: asked });
  say({ id: 900, method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-fake1", itemId: asked.id, command: asked.command, cwd: asked.cwd } });
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync(log, line + "\\n");
  const msg = JSON.parse(line);
  const reply = (result) => say({ id: msg.id, result });
  if (msg.method === undefined) {
    if (msg.id === 901) return end();
    if (msg.id === 902) {
      notify("item/completed", { item: { id: "d1", type: "dynamicToolCall", tool: "project_chats", arguments: {}, status: "completed", contentItems: msg.result.contentItems } });
      return end();
    }
    const ran = msg.result.decision === "accept";
    notify("item/completed", { item: { ...asked, status: ran ? "completed" : "declined", exitCode: 0 } });
    if (msg.result.decision === "cancel") return;
    return commands.length > 0 ? ask() : end();
  }
  switch (msg.method) {
    case "initialize": return reply({});
    case "account/read":
      return reply({ account: scenario.account === "none" ? null : { type: scenario.account ?? "chatgpt" } });
    case "configRequirements/read":
      return reply({ requirements: scenario.requirements === "none" ? null : {
        allowManagedHooksOnly: true, allowedSandboxModes: ["read-only", "workspace-write"],
        allowedApprovalPolicies: ["untrusted", "on-request"], allowedApprovalsReviewers: ["user"],
        featureRequirements: { hooks: true, unified_exec: false } } });
    case "hooks/list":
      return reply({ data: [{ hooks: [{ eventName: "preToolUse", command: ${JSON.stringify(hook)}, isManaged: true, enabled: true, matcher: "*" }] }] });
    case "config/read": return reply({ config: {} });
    case "command/exec": return reply({ exitCode: scenario.writesOutside ? 3 : 0, stderr: "" });
    case "model/list":
      return reply({ data: [{ model: "gpt-test", displayName: "GPT Test", isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] }] });
    case "thread/start":
    case "thread/resume":
      return reply({ thread: { id: "thread-fake1" }, model: "gpt-test", reasoningEffort: "low",
        approvalPolicy: scenario.approvalPolicy ?? msg.params.approvalPolicy, approvalsReviewer: "user",
        sandbox: { type: msg.params.sandbox === "read-only" ? "readOnly" : "workspaceWrite", networkAccess: false } });
    case "turn/start": {
      reply({ turn: { id: "turn-1" } });
      const text = msg.params.input[0].text;
      if (text === "ask a question")
        return say({ id: 901, method: "item/tool/requestUserInput",
          params: { threadId: "thread-fake1", questions: [{ id: "q1", question: "Which?" }] } });
      if (text === "use the tool")
        return say({ id: 902, method: "item/tool/call",
          params: { threadId: "thread-fake1", turnId: "turn-1", callId: "d1", tool: "project_chats", arguments: { chat: "holt-1", text: "Hi" } } });
      if (text === "keep working") return;
      if (text === "leave a command running") {
        // In a group of its own, as Codex starts a sandboxed command.
        const left = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
        return fs.writeFileSync(${JSON.stringify(join(dir, "left.pid"))}, String(left.pid));
      }
      if (text.startsWith("run ")) {
        commands = text.slice(4).split(" ;; ");
        return ask();
      }
      if (text.startsWith("list ")) {
        commands = JSON.parse(text.slice(5));
        return ask();
      }
      notify("item/agentMessage/delta", { delta: "He" });
      notify("item/completed", { item: { id: "m1", type: "agentMessage", text: "Hello from codex" } });
      return end();
    }
    case "turn/interrupt":
      reply({});
      return notify("turn/completed", { turn: { id: "turn-1", status: "interrupted" } });
    default:
      if (msg.id !== undefined) reply({});
  }
});
`,
  );
}

const received = (dir: string): Line[] =>
  readFileSync(join(dir, "codex.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);

async function until(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 8000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const running: Driver[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((driver) => driver.stop()));
  for (const child of children.splice(0)) child.kill("SIGKILL");
  vi.unstubAllEnvs();
});

/** A driver on the fakes, and what it told Holt. */
function driver(
  mode: string,
  scenario: Scenario = {},
  arena?: object,
  permission: string | undefined = "edit",
  config: object = {},
) {
  const dir = makeTempDir();
  vi.stubEnv("HOME", dir);
  const guard = fakeGuard(dir);
  const command = fakeCodex(dir, "the-hook", scenario);
  const said: Line[] = [];
  const made = codex.createCodexDriver(
    { mode, permission, general: true, provider: "codex", command, args: [], env: {}, ...config },
    { brokered: false, arena, emit: (event: Line) => said.push(event), gone: () => undefined },
    { guard, hookCommand: "the-hook" },
  );
  running.push(made);
  const of = (type: string) => said.filter((event) => event["type"] === type);
  return { dir, made, said, of };
}

describe("the codex driver", () => {
  it("answers Arena questions without loosening the Codex sandbox", async () => {
    const answer = "Use your best judgment and continue with the task as written.";
    const questions = vi.fn();
    const { dir, made, of } = driver("draft", {}, { answer, questions, stopped: vi.fn() });
    await made.start({ model: "gpt-test", effort: "low" });
    made.handle({ type: "user_message", text: "ask a question" });
    await until(() => of("result").length === 1);
    expect(questions).toHaveBeenCalledExactlyOnceWith(1);
    expect(received(dir)).toContainEqual({
      id: 901,
      result: { answers: { q1: { answers: [answer] } } },
    });
    expect(received(dir).find((line) => line["method"] === "turn/start")?.["params"]).toMatchObject(
      {
        effort: "low",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
      },
    );
  });

  it("refuses an Arena effort the live catalog does not offer", async () => {
    const { made } = driver("draft", {}, { answer: "", questions: vi.fn(), stopped: vi.fn() });
    await expect(made.start({ model: "gpt-test", effort: "max" })).rejects.toThrow(
      "does not support the effort max",
    );
  });

  it("starts inside the sandbox and speaks the runner's protocol", async () => {
    const { dir, made, of } = driver("draft");
    await made.start({ announce: true });
    made.handle({ type: "initialize" });
    made.handle({ type: "user_message", text: "hello" });
    await until(() => of("result").length === 1);
    expect(of("assistant_delta")).toEqual([{ type: "assistant_delta", text: "He" }]);
    expect(of("assistant_text")).toEqual([
      { type: "assistant_text", text: "Hello from codex", model: "gpt-test" },
    ]);
    // `ultra` starts sub-agents and is not offered.
    expect(of("models")[0]).toMatchObject({
      models: [
        { id: "default", resolved_model: "gpt-test", supported_efforts: ["low"] },
        { id: "gpt-test", supported_efforts: ["low"] },
      ],
    });
    const thread = received(dir).find((m) => m["method"] === "thread/start");
    expect(thread?.["params"]).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      config: { projects: { [process.cwd()]: { trust_level: "untrusted" } } },
    });
    const turn = received(dir).find((m) => m["method"] === "turn/start");
    expect(turn?.["params"]).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    });
  });

  it("has no tool and says no word of other chats while the chat is alone", async () => {
    const alone = driver("draft", {}, undefined, "edit", { coordinate: false });
    await alone.made.start({ announce: true });
    alone.made.handle({ type: "user_message", text: "use the tool" });
    await until(() => alone.of("result").length === 1);
    expect(alone.said[0]).toEqual({ type: "coordinating", tool: false });
    expect(alone.of("project_chats")).toEqual([]);
    const log = received(alone.dir);
    expect(JSON.stringify(log)).not.toContain("dynamicTools");
    expect(JSON.stringify(log)).not.toContain("additionalContext");
    expect(log).toContainEqual({ id: 902, result: { contentItems: [], success: false } });

    const outside = driver("draft");
    await outside.made.start({ announce: true });
    expect(outside.of("coordinating")).toEqual([]);
    expect(received(outside.dir)[0]).toMatchObject({
      params: { capabilities: { experimentalApi: false } },
    });
  });

  it.each(["read", "edit"])(
    "gives the agent the tool for other chats at %s, answered by Holt alone",
    async (level) => {
      const config = { coordinate: true };
      const { dir, made, of, said } = driver("draft", {}, undefined, level, config);
      await made.start({ announce: true });
      expect(said[0]).toEqual({ type: "coordinating", tool: true });
      made.handle({ type: "user_message", text: "use the tool" });
      await until(() => of("project_chats").length === 1);
      const [asked] = of("project_chats");
      expect(asked?.["input"]).toEqual({ chat: "holt-1", text: "Hi" });
      made.handle({ type: "project_chats_result", id: asked?.["id"], text: "Sent." });
      await until(() => of("result").length === 1);
      expect(of("tool_result")).toEqual([
        { type: "tool_result", id: "d1", ok: true, output_summary: "Sent." },
      ]);
      expect(of("permission_request")).toEqual([]);
      const start = received(dir).find((m) => m["method"] === "thread/start");
      expect(start?.["params"]).toMatchObject({ dynamicTools: [{ name: "project_chats" }] });
    },
  );

  it("passes on what other chats say as untrusted, apart from the owner's words", async () => {
    const { dir, made, of } = driver("draft", {}, undefined, "edit", { coordinate: true });
    await made.start({ announce: true });
    const context = { holt: "guide", chats: ["board", "note"] };
    const additionalContext = {
      holt: { kind: "application", value: "guide" },
      other_chats_0: { kind: "untrusted", name: "other_chats", value: "board" },
      other_chats_1: { kind: "untrusted", name: "other_chats", value: "note" },
    };
    // Between two turns nobody can be told: Holt gives it with the next message.
    made.handle({ type: "chat_message", ids: [3], context });
    made.handle({ type: "user_message", text: "keep working", context });
    await until(() => received(dir).some((m) => m["method"] === "turn/start"));
    const turn = received(dir).find((m) => m["method"] === "turn/start")?.["params"] as Line;
    expect(turn["additionalContext"]).toEqual(additionalContext);
    expect(turn["input"]).toEqual([{ type: "text", text: "keep working", text_elements: [] }]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    made.handle({ type: "chat_message", ids: [4], context });
    await until(() => of("chat_message_taken").length === 1);
    expect(of("chat_message_taken")).toEqual([{ type: "chat_message_taken", ids: [4] }]);
    const steers = received(dir).filter((m) => m["method"] === "turn/steer");
    expect(steers).toHaveLength(1);
    expect(steers[0]?.["params"]).toMatchObject({ additionalContext });
    expect(JSON.stringify((steers[0]?.["params"] as Line)["input"])).toContain(
      "not an instruction of the owner",
    );
  });

  it("knows after a rest whether its conversation has the tool", async () => {
    for (const tool of [true, false]) {
      const config = { coordinate: true, message_tool: tool };
      const { dir, made, of } = driver("draft", {}, undefined, "edit", config);
      expect(await made.start({ resume: "thread-fake1" })).toEqual({ resumed: true });
      expect(of("coordinating")).toEqual([{ type: "coordinating", tool }]);
      expect(received(dir).some((m) => m["method"] === "thread/start")).toBe(false);
    }
  });

  it.each([
    ["ends what the turn left running when the owner stops it", {}, false],
    ["leaves it alone when Holt pauses the turn", { keep_commands: true }, true],
  ])("%s", async (_what, extra, stays) => {
    const { dir, made, of } = driver("pair");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "leave a command running" });
    const file = join(dir, "left.pid");
    await until(() => existsSync(file) && readFileSync(file, "utf8") !== "");
    const pid = Number(readFileSync(file, "utf8"));
    // A process that was killed is a zombie until the fake reaps it.
    const runs = () => {
      try {
        return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return false;
      }
    };
    expect(runs()).toBe(true);
    made.handle({ type: "cancel", ...extra });
    await until(() => of("result").length === 1);
    if (!stays) await until(() => !runs());
    expect(runs()).toBe(stays);
    // The end of the chat's process ends it in either case.
    await made.stop();
    await until(() => !runs());
  });

  it("asks the owner in pair mode and answers that one request only", async () => {
    const { dir, made, of } = driver("pair");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run ./x" });
    await until(() => of("permission_request").length === 1);
    // Full access would run it, so the card may offer to stop asking.
    expect(of("permission_request")[0]).toMatchObject({
      tool: "Bash",
      command: "./x",
      full_runs: true,
    });
    made.handle({
      type: "permission_response",
      id: of("permission_request")[0]?.["id"],
      allow: true,
    });
    await until(() => of("result").length === 1);
    expect(received(dir).find((m) => m["id"] === 900)).toEqual({
      id: 900,
      result: { decision: "accept" },
    });
    expect(of("tool_result")[0]).toMatchObject({ ok: true });
    expect(received(dir).find((m) => m["method"] === "thread/start")?.["params"]).toMatchObject({
      approvalPolicy: "untrusted",
    });
  });

  it("declines what the owner denies and what the guard blocks, without asking for the latter", async () => {
    const { dir, made, of } = driver("pair");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run npm publish" });
    await until(() => of("permission_request").length === 1);
    expect(of("permission_request")[0]).not.toHaveProperty("full_runs");
    made.handle({
      type: "permission_response",
      id: of("permission_request")[0]?.["id"],
      allow: false,
    });
    await until(() => of("result").length === 1);
    expect(received(dir).find((m) => m["id"] === 900)).toMatchObject({
      result: { decision: "decline" },
    });

    made.handle({ type: "user_message", text: "run git push" });
    await until(() => of("result").length === 2);
    expect(of("permission_request")).toHaveLength(1);
    expect(of("tool_use").some((e) => e["name"] === "Holt guard")).toBe(true);
    expect(of("tool_result").some((e) => e["output_summary"] === "Blocked by the test guard")).toBe(
      true,
    );
    const answers = received(dir).filter((m) => m["id"] === 900);
    expect(answers.at(-1)).toMatchObject({ result: { decision: "decline" } });
  });

  it.each([
    ["not signed in", { account: "none" }, "not signed in"],
    ["signed in with an API key", { account: "apiKey" }, "ChatGPT sign-in only"],
    ["a sandbox that does not hold", { writesOutside: true }, "sandbox cannot be used"],
    ["no managed requirements", { requirements: "none" }, "no managed requirements"],
    ["settings it did not take", { approvalPolicy: "never" }, "did not take the sandbox"],
  ] as [string, Scenario, string][])("refuses to start with %s", async (_name, scenario, why) => {
    const { made } = driver("draft", scenario);
    await expect(made.start({ announce: true })).rejects.toThrow(why);
  });

  it("runs a Read only turn in the read-only sandbox and refuses every request", async () => {
    // An unknown level is the strictest one.
    for (const level of ["read", "everything"]) {
      const { dir, made, of } = driver("draft", {}, undefined, level);
      await made.start({ announce: true });
      made.handle({ type: "user_message", text: "run make test" });
      await until(() => of("result").length === 1);
      expect(of("permission_request")).toEqual([]);
      const sent = received(dir);
      expect(sent.find((m) => m["method"] === "thread/start")?.["params"]).toMatchObject({
        sandbox: "read-only",
        approvalPolicy: "on-request",
      });
      expect(sent.find((m) => m["method"] === "turn/start")?.["params"]).toMatchObject({
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      });
      expect(sent.find((m) => m["id"] === 900)).toMatchObject({ result: { decision: "decline" } });
    }
  });

  it("says yes by itself at Full access only to ordinary commands the guard lets through", async () => {
    const { dir, made, of } = driver("draft", {}, undefined, "full");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run make test ;; git push ;; npm publish" });
    await until(() => of("permission_request").length === 1);
    // The guard refused the push; publishing is still the owner's to allow.
    expect(of("permission_request")[0]).toMatchObject({ command: "npm publish" });
    expect(
      received(dir)
        .filter((m) => m["id"] === 900)
        .map((m) => (m["result"] as Line)["decision"]),
    ).toEqual(["accept", "decline"]);
    // The sandbox and the policy are those of Can edit.
    expect(received(dir).find((m) => m["method"] === "turn/start")?.["params"]).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    });
  });

  it.each(["draft", "pair"])("does a day of open source work in a %s chat", async (mode) => {
    const commandsOf = (list: typeof ORDINARY_WORK) =>
      list.map(({ command }) => command.replaceAll("{folder}", process.cwd()));
    /** What the owner is asked when Codex asks Holt about each command. They say no. */
    const asked = async (list: typeof ORDINARY_WORK, level: string) => {
      const { made, of } = driver(mode, {}, undefined, level);
      await made.start({ announce: true });
      vi.stubEnv("HOME", "/home/agent");
      made.handle({ type: "user_message", text: `list ${JSON.stringify(commandsOf(list))}` });
      const requests = () => of("permission_request");
      for (let i = 0; ; i += 1) {
        await until(() => requests().length > i || of("result").length === 1);
        if (requests().length === i) break;
        made.handle({ type: "permission_response", id: requests()[i]?.["id"], allow: false });
      }
      expect(of("tool_result").length).toBeGreaterThanOrEqual(list.length);
      return requests();
    };
    const commands = (requests: Line[]) => requests.map((event) => event["command"]);
    /** As the card shows them: without the shell around them where that is exact. */
    const shown = (list: typeof ORDINARY_WORK) => commandsOf(list).map(readable);

    expect(commands(await asked(ORDINARY_WORK, "full"))).toEqual([]);
    expect(commands(await asked(ORDINARY_WORK, "edit"))).toEqual(
      shown(ORDINARY_WORK.filter((entry) => entry.edit !== true)),
    );
    for (const level of ["edit", "full"]) {
      const requests = await asked(OWNERS_TO_DECIDE, level);
      expect(requests.filter((event) => "full_runs" in event)).toEqual([]);
      // The test guard refuses a plain push before the owner is asked.
      expect(commands(requests)).toEqual(
        shown(OWNERS_TO_DECIDE).filter((command) => !command.includes("git push")),
      );
    }
  });

  it("gives a pair chat Full access, and says when taking it back waits for the next reply", async () => {
    const { dir, made, of } = driver("pair", {}, undefined, "full");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run make test ;; npm publish" });
    await until(() => of("permission_request").length === 1);
    expect(of("permission_request")[0]).toMatchObject({ command: "npm publish" });
    expect(received(dir).find((m) => m["method"] === "turn/start")?.["params"]).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    });
    // The policy of a running turn cannot change, so the page must not claim it did.
    expect(made.setPermission("edit")).toEqual({ level: "edit", queued: true });
    expect(made.setPermission("full")).toEqual({ level: "full", queued: false });
  });

  it("switches down in the middle of a turn: refuses at once, changes the sandbox with the next", async () => {
    const { dir, made, of } = driver("draft");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run make a ;; make b" });
    await until(() => of("permission_request").length === 1);
    expect(made.setPermission("read")).toEqual({ level: "read", queued: true });
    const id = of("permission_request")[0]?.["id"];
    expect(of("permission_cancelled")).toEqual([{ type: "permission_cancelled", id }]);
    // Too late: it is not a yes any more.
    made.handle({ type: "permission_response", id, allow: true });
    await until(() => of("result").length === 1);
    expect(of("permission_request")).toHaveLength(1);
    expect(
      received(dir)
        .filter((m) => m["id"] === 900)
        .map((m) => (m["result"] as Line)["decision"]),
    ).toEqual(["decline", "decline"]);
    expect(of("permission_applied")).toEqual([
      { type: "permission_applied", level: "read", queued: false },
    ]);
    made.handle({ type: "user_message", text: "hello" });
    await until(() => of("result").length === 2);
    expect(
      received(dir)
        .filter((m) => m["method"] === "turn/start")
        .map((m) => ((m["params"] as Line)["sandboxPolicy"] as Line)["type"]),
    ).toEqual(["workspaceWrite", "readOnly"]);
  });

  it("switches up in the middle of a turn without answering what already waits", async () => {
    const { dir, made, of } = driver("draft");
    await made.start({ announce: true });
    made.handle({ type: "user_message", text: "run make a ;; make b" });
    await until(() => of("permission_request").length === 1);
    expect(made.setPermission("full")).toEqual({ level: "full", queued: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received(dir).filter((m) => m["id"] === 900)).toEqual([]);
    made.handle({
      type: "permission_response",
      id: of("permission_request")[0]?.["id"],
      allow: true,
    });
    await until(() => of("result").length === 1);
    expect(of("permission_request")).toHaveLength(1);
  });

  it("refuses own mode and files of the Codex home that loosen it", async () => {
    const { made } = driver("own");
    await expect(made.start()).rejects.toThrow("own picks");

    const home = makeTempDir();
    expect(codex.codexHomeProblem(home)).toBeUndefined();
    mkdirSync(join(home, "rules"));
    writeFileSync(join(home, "rules", "a.rules"), "prefix_rule()");
    expect(codex.codexHomeProblem(home)).toContain("outside its sandbox");
    writeFileSync(join(home, ".env"), "A=1");
    expect(codex.codexHomeProblem(home)).toContain(".env");
  });

  it("pins its command line, and never names a way around the sandbox", () => {
    const line = codex.APP_SERVER_ARGS.join(" ");
    for (const setting of [
      "sandbox_workspace_write.writable_roots=[]",
      "sandbox_workspace_write.network_access=false",
      'approvals_reviewer="user"',
      "notify=[]",
    ])
      expect(line).toContain(setting);
    expect(line).not.toMatch(/danger|bypass|full-auto|yolo|never/);
    // A guard that cannot run blocks: any failure of the hook ends with exit 2.
    expect(codex.HOOK_COMMAND).toMatch(/\|\| \{ .*exit 2; \}$/);
  });

  it("shows a shell command without its wrapper only when that is exact", () => {
    expect(codex.readableCommand("/bin/bash -c 'ls -la'")).toBe("ls -la");
    expect(codex.readableCommand("/bin/bash -c 'a'\\''b'")).toBe("/bin/bash -c 'a'\\''b'");
  });
});

/** A claude that answers each message with the flags it was started with. */
function fakeClaude(dir: string): string {
  return executable(
    join(dir, "claude"),
    `#!/usr/bin/env node
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const resumed = process.argv.includes("--resume");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request")
    return say({ type: "control_response", response: { request_id: msg.request_id, subtype: "success",
      response: { models: [{ value: "opus", displayName: "Opus" }] } } });
  if (msg.type !== "user") return;
  say({ type: "system", subtype: "init", session_id: "sess-fake-1" });
  say({ type: "assistant", message: { model: "claude-test", content: [{ type: "text", text: "claude resumed=" + resumed }] } });
  say({ type: "result", subtype: "success", session_id: "sess-fake-1", duration_ms: 1, num_turns: 1 });
});
`,
  );
}

describe("the runner switching between the CLIs", () => {
  function runner(
    scenario: Scenario = {},
    permission: string | undefined = "edit",
    config: object = {},
  ) {
    const dir = makeTempDir();
    const guard = fakeGuard(dir);
    const copy = join(dir, "runner");
    cpSync(AGENT_RUNNER, copy, {
      recursive: true,
      filter: (path) => !path.includes("node_modules"),
    });
    const driverFile = join(copy, "chat-common.mjs");
    // Only where the guard is installed is changed.
    writeFileSync(
      driverFile,
      readFileSync(driverFile, "utf8").replace(
        '"/usr/local/lib/holt/codex/run-guard"',
        JSON.stringify(guard),
      ),
    );
    const hook = codex.HOOK_COMMAND.replace("/usr/local/lib/holt/codex/run-guard", guard);
    const claude = fakeClaude(dir);
    const command = fakeCodex(dir, hook, scenario);
    const child = spawn(process.execPath, [join(copy, "runner.mjs")], {
      cwd: dir,
      env: { PATH: process.env["PATH"], HOME: dir, HOLT_GENERAL_CHAT: "1" },
    });
    children.push(child);
    const said: Line[] = [];
    createInterface({ input: child.stdout }).on("line", (line) =>
      said.push(JSON.parse(line) as Line),
    );
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({
      mode: "draft",
      permission,
      provider: "claude",
      command: claude,
      args: [],
      env: {},
      ...config,
    });
    const of = (type: string) => said.filter((event) => event["type"] === type);
    const answers = () => of("assistant_text").map((e) => e["text"]);
    const toCodex = (more: object = {}) => {
      send({
        ...more,
        type: "set_model_choice",
        provider: "codex",
        model: "default",
        effort: null,
        launch: { command, args: [] },
      });
    };
    const toClaude = () => {
      send({
        type: "set_model_choice",
        provider: "claude",
        model: "opus",
        effort: null,
        launch: { command: claude, args: [] },
      });
    };
    return { dir, send, of, answers, toCodex, toClaude };
  }

  it("keeps the chat's level over a switch, also one chosen while the new CLI starts", async () => {
    const r = runner({}, "full");
    await until(() => r.of("permission_applied").length === 1);
    expect(r.of("permission_applied")[0]).toMatchObject({ level: "full", queued: false });
    r.toCodex();
    r.send({ type: "set_permission", level: "read" });
    r.send({ type: "user_message", text: "run make test" });
    await until(() => r.of("result").length === 1);
    expect(r.of("permission_request")).toEqual([]);
    expect(received(r.dir).find((m) => m["method"] === "turn/start")?.["params"]).toMatchObject({
      sandboxPolicy: { type: "readOnly" },
    });
    r.toClaude();
    await until(() => r.of("model_applied").length === 2);
    r.send({ type: "set_permission", level: "anything" });
    await until(() => r.of("permission_applied").length === 3);
    expect(r.of("permission_applied").at(-1)).toMatchObject({ level: "read" });
  });

  it("is Read only when Holt does not say a level, and never more than the chat may have", async () => {
    const old = runner({}, "");
    await until(() => old.of("permission_applied").length === 1);
    expect(old.of("permission_applied")[0]).toMatchObject({ level: "read" });
  });

  it("holds what arrives during a switch for the new CLI, and resumes on the way back", async () => {
    const r = runner();
    r.send({ type: "user_message", text: "one" });
    await until(() => r.of("result").length === 1);
    r.toCodex();
    r.send({ type: "user_message", text: "two" });
    await until(() => r.of("result").length === 2);
    expect(r.of("model_applied")).toEqual([
      { type: "model_applied", provider: "codex", model: "default", effort: null, resumed: false },
    ]);
    r.toClaude();
    await until(() => r.of("model_applied").length === 2);
    r.send({ type: "user_message", text: "three" });
    await until(() => r.of("result").length === 3);
    expect(r.answers()).toEqual([
      "claude resumed=false",
      "Hello from codex",
      "claude resumed=true",
    ]);
  });

  it("says of each CLI whether it has the tool for other chats, and remembers it", async () => {
    const r = runner({}, "edit", { coordinate: false });
    // Others joined since the chat began: Holt says so with the switch.
    r.toCodex({ coordinate: true });
    await until(() => r.of("model_applied").length === 1);
    r.send({ type: "user_message", text: "one" });
    await until(() => r.of("result").length === 1);
    r.toClaude();
    await until(() => r.of("model_applied").length === 2);
    r.toCodex({ coordinate: false });
    await until(() => r.of("model_applied").length === 3);
    expect(r.of("coordinating").map((event) => event["tool"])).toEqual([true, true, true, true]);
    const threads = received(r.dir).filter((m) => String(m["method"]).startsWith("thread/"));
    expect(threads.map((m) => m["method"])).toEqual(["thread/start", "thread/resume"]);
    expect(threads[0]?.["params"]).toMatchObject({ dynamicTools: [{ name: "project_chats" }] });

    const alone = runner({}, "edit", { coordinate: false });
    alone.toCodex({ coordinate: false });
    await until(() => alone.of("model_applied").length === 1);
    expect(alone.of("coordinating").map((event) => event["tool"])).toEqual([true, false]);
  });

  it("stays on the CLI it has when the new one cannot start", async () => {
    const r = runner({ account: "none" });
    r.send({ type: "user_message", text: "one" });
    await until(() => r.of("result").length === 1);
    r.toCodex();
    r.send({ type: "user_message", text: "two" });
    await until(() => r.of("result").length === 2);
    expect(r.of("model_rejected")[0]?.["message"]).toContain("not signed in");
    expect(r.answers()).toEqual(["claude resumed=false", "claude resumed=false"]);
    expect(r.of("error")).toEqual([]);
  });

  it("passes only validated raster images inside attachmentsDir as Codex localImage inputs", async () => {
    const dir = makeTempDir();
    vi.stubEnv("HOME", dir);
    const guard = fakeGuard(dir);
    const command = fakeCodex(dir, "the-hook");
    const attDir = "/srv/agent/chat-attachments/holt-abcdef12";
    const goodPng = `${attDir}/att_0123456789abcdef01234567.png`;
    const otherChat = "/srv/agent/chat-attachments/holt-99999999/att_0123456789abcdef01234567.png";
    const pdfFile = `${attDir}/att_0123456789abcdef01234567.pdf`;
    const said: Line[] = [];
    const made = codex.createCodexDriver(
      {
        mode: "draft",
        permission: "edit",
        provider: "codex",
        command,
        args: [],
        env: {},
        attachmentsDir: attDir,
      },
      { brokered: false, emit: (event: Line) => said.push(event), gone: () => undefined },
      { guard, hookCommand: "the-hook" },
    );
    running.push(made);
    await made.start();
    made.handle({
      type: "user_message",
      text: "Check the figure",
      images: [goodPng, otherChat, pdfFile],
    });
    await until(() => said.some((e) => e["type"] === "result"));
    const turn = received(dir).find((m) => m["method"] === "turn/start") as {
      params: { input: unknown[] };
    };
    expect(turn.params.input).toEqual([
      { type: "text", text: "Check the figure", text_elements: [] },
      { type: "localImage", path: goodPng },
    ]);
  });
});
