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
import { firstMessageAfterSwitch } from "./fixtures/long-chat.js";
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
}

const { CODEX_TURN } = (await import(
  pathToFileURL(join(AGENT_RUNNER, "arena-runner.mjs")).href
)) as { CODEX_TURN: object };
const codex = (await import(
  pathToFileURL(join(AGENT_RUNNER, "chat-codex.mjs")).href
)) as CodexModule;

const { readableCommand } = (await import(
  pathToFileURL(join(AGENT_RUNNER, "chat-common.mjs")).href
)) as { readableCommand: (command: string) => string };

const readable = (command: string) =>
  readableCommand(`/bin/bash -c '${command.replaceAll("'", `'"'"'`)}'`);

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
  /** What Codex reports of a turn instead of what it was given. */
  held?: object;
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
      if (msg.result)
        notify("item/completed", { item: { id: "d1", type: "dynamicToolCall", tool: "delegate", arguments: {},
          status: msg.result.success ? "completed" : "failed", contentItems: msg.result.contentItems } });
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
      const { sandboxPolicy, approvalPolicy, approvalsReviewer } = msg.params;
      notify("thread/settings/updated", { threadSettings: { sandboxPolicy, approvalPolicy, approvalsReviewer, ...scenario.held } });
      reply({ turn: { id: "turn-1" } });
      const text = msg.params.input[0].text;
      if (text === "ask a question")
        return say({ id: 901, method: "item/tool/requestUserInput",
          params: { threadId: "thread-fake1", questions: [{ id: "q1", question: "Which?" }] } });
      if (text === "ask a helper")
        return say({ id: 902, method: "item/tool/call",
          params: { threadId: "thread-fake1", turnId: "turn-1", callId: "d1", namespace: null, tool: "delegate", arguments: { tasks: [] } } });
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
  tools?: object[],
  extra: object = {},
) {
  const dir = makeTempDir();
  vi.stubEnv("HOME", dir);
  const guard = fakeGuard(dir);
  const command = fakeCodex(dir, "the-hook", scenario);
  const said: Line[] = [];
  const made = codex.createCodexDriver(
    {
      mode,
      permission,
      general: true,
      provider: "codex",
      command,
      args: [],
      env: {},
      tools,
      ...extra,
    },
    { brokered: false, arena, emit: (event: Line) => said.push(event), gone: () => undefined },
    { guard, hookCommand: "the-hook" },
  );
  running.push(made);
  const of = (type: string) => said.filter((event) => event["type"] === type);
  return { dir, made, said, of };
}

describe("the codex driver", () => {
  it("answers Arena questions, with Arena's sandbox in place of Codex's own", async () => {
    const answer = "Use your best judgment and continue with the task as written.";
    const questions = vi.fn();
    const { dir, made, of } = driver(
      "draft",
      {},
      { answer, questions, stopped: vi.fn(), codexTurn: CODEX_TURN },
      "full",
    );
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
        approvalPolicy: "untrusted",
        sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" },
      },
    );
    // Its own sandbox cannot start inside Arena's, so it is not tried.
    expect(received(dir).some((line) => line["method"] === "command/exec")).toBe(false);
  });

  it("asks in Arena exactly where a Full access chat asks", async () => {
    const list = [
      ...[...ORDINARY_WORK.slice(0, 6), ...OWNERS_TO_DECIDE.slice(0, 8)].map((one) => one.command),
      "git push",
      "node --test",
    ];
    const asked = async (arena?: object) => {
      const { made, said, of } = driver("draft", {}, arena, "full");
      await made.start({});
      made.handle({ type: "user_message", text: `list ${JSON.stringify(list)}` });
      const answered = new Set<unknown>();
      await until(() => {
        for (const { id } of of("permission_request")) {
          if (!answered.has(id))
            made.handle({ type: "permission_response", id, allow: false, message: "No." });
          answered.add(id);
        }
        return of("result").length === 1;
      });
      return said
        .filter(({ type }) => type === "permission_request" || type === "tool_use")
        .map(({ type, name, input_summary: text }) => [type, name, text]);
    };
    const chat = await asked();
    const refusal = vi.fn(() => "Not that.");
    expect(chat.filter(([type]) => type === "permission_request").length).toBeGreaterThan(3);
    expect(
      await asked({
        answer: "",
        questions: vi.fn(),
        stopped: vi.fn(),
        codexTurn: CODEX_TURN,
        refusal,
      }),
    ).toEqual(chat);
    expect(refusal).toHaveBeenCalledTimes(chat.filter(([, name]) => name === "Holt guard").length);
  });

  it.each([
    ["its own sandbox", { sandboxPolicy: { type: "workspaceWrite", networkAccess: false } }],
    ["no sandbox at all", { sandboxPolicy: { type: "dangerFullAccess" } }],
    ["commands it does not ask about", { approvalPolicy: "on-request" }],
    ["another reviewer", { approvalsReviewer: "auto_review" }],
  ])("refuses an Arena turn that Codex runs with %s", async (_, held) => {
    const { dir, made, of } = driver(
      "draft",
      { held },
      { answer: "", questions: vi.fn(), stopped: vi.fn(), codexTurn: CODEX_TURN },
      "full",
    );
    await made.start({});
    made.handle({ type: "user_message", text: "run ls" });
    await until(() => received(dir).some(({ id }) => id === 900));
    expect(of("error")[0]?.["message"]).toMatch(/did not take Arena's sandbox/);
    expect(received(dir).find(({ id }) => id === 900)?.["result"]).toEqual({ decision: "decline" });
  });

  it("never gives a chat Arena's sandbox, whatever its config says", async () => {
    // Only what starts a driver can say it is Arena's, and the runner of chats does not.
    expect(readFileSync(join(AGENT_RUNNER, "runner.mjs"), "utf8")).not.toMatch(/arena/i);
    expect(readFileSync(join(AGENT_RUNNER, "chat-codex.mjs"), "utf8")).not.toContain(
      "externalSandbox",
    );
    const external = { type: "externalSandbox", networkAccess: "enabled" };
    const { dir, made, of } = driver("draft", {}, undefined, "full", undefined, {
      arena: { answer: "" },
      host: { arena: {} },
      sandbox: "external-sandbox",
      sandboxPolicy: external,
      env: { HOLT_ARENA: "1" },
    });
    await made.start({ arena: true, sandboxPolicy: external });
    made.handle({ type: "user_message", text: "hello", arena: true, sandboxPolicy: external });
    await until(() => of("result").length === 1);
    const sent = received(dir);
    expect(sent.some(({ method }) => method === "command/exec")).toBe(true);
    expect(JSON.stringify(sent)).not.toContain("externalSandbox");
    expect(sent.find(({ method }) => method === "turn/start")?.["params"]).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    });
  });

  it("refuses an Arena effort the live catalog does not offer", async () => {
    const { made } = driver(
      "draft",
      {},
      { answer: "", questions: vi.fn(), stopped: vi.fn(), codexTurn: CODEX_TURN },
    );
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

  it.each([true, false])("asks Holt when the agent calls a tool of Holt's (ok: %s)", async (ok) => {
    const tool = { name: "delegate", description: "Asks a helper.", inputSchema: {} };
    const { dir, made, of } = driver("draft", {}, undefined, "read", [tool]);
    await made.start({ announce: true });
    expect(received(dir).find((m) => m["method"] === "initialize")?.["params"]).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    expect(received(dir).find((m) => m["method"] === "thread/start")?.["params"]).toMatchObject({
      dynamicTools: [{ type: "function", ...tool }],
    });
    made.handle({ type: "user_message", text: "ask a helper" });
    await until(() => of("holt_tool").length === 1);
    const [call] = of("holt_tool");
    expect(call).toMatchObject({ name: "delegate", input: { tasks: [] } });
    made.handle({ type: "holt_tool_result", id: call?.["id"], ok, text: "Seen" });
    made.handle({ type: "holt_tool_result", id: call?.["id"], ok, text: "late" });
    await until(() => of("result").length === 1);
    expect(received(dir).filter((m) => m["id"] === 902)).toEqual([
      { id: 902, result: { contentItems: [{ type: "inputText", text: "Seen" }], success: ok } },
    ]);
    expect(of("tool_result")[0]).toMatchObject({ ok, output_summary: "Seen" });
  });

  it("has no tools of Holt's unless it is given them", async () => {
    const { dir, made, of } = driver("draft");
    await made.start({ announce: true });
    expect(received(dir).find((m) => m["method"] === "initialize")?.["params"]).toMatchObject({
      capabilities: { experimentalApi: false },
    });
    expect(
      received(dir).find((m) => m["method"] === "thread/start")?.["params"],
    ).not.toHaveProperty("dynamicTools");
    made.handle({ type: "user_message", text: "ask a helper" });
    await until(() => of("result").length === 1);
    expect(of("holt_tool")).toEqual([]);
    expect(received(dir).find((m) => m["id"] === 902)).toHaveProperty("error");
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

  describe.each(["draft", "pair"])("open source work in a %s chat", (mode) => {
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

    it("runs ordinary commands without asking at Full access", async () => {
      expect(commands(await asked(ORDINARY_WORK, "full"))).toEqual([]);
    });

    it("asks for ordinary commands outside Can edit", async () => {
      expect(commands(await asked(ORDINARY_WORK, "edit"))).toEqual(
        shown(ORDINARY_WORK.filter((entry) => entry.edit !== true)),
      );
    });

    it.each(["edit", "full"])("leaves owner decisions to the owner at %s", async (level) => {
      const requests = await asked(OWNERS_TO_DECIDE, level);
      expect(requests.filter((event) => "full_runs" in event)).toEqual([]);
      // The test guard refuses a plain push before the owner is asked.
      expect(commands(requests)).toEqual(
        shown(OWNERS_TO_DECIDE).filter((command) => !command.includes("git push")),
      );
    });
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
    expect(readableCommand("/bin/bash -c 'ls -la'")).toBe("ls -la");
    expect(readableCommand("/bin/bash -c 'a'\\''b'")).toBe("a'b");
    // As Codex quotes a file that it writes with a heredoc.
    expect(
      readableCommand(`/bin/bash -lc "cat > a.mjs <<'EOF'\nif ("'!x) y = '"\\"\\$a\\\\n\\";\nEOF"`),
    ).toBe(`cat > a.mjs <<'EOF'\nif (!x) y = "$a\\n";\nEOF`);
    // What the outer shell would still fill in or run is left as it is.
    for (const command of [
      '/bin/bash -c "echo $(id)"',
      '/bin/bash -c "echo `id`"',
      '/bin/bash -c "echo $HOME"',
      "/bin/bash -c ls; rm -rf x",
      "/bin/bash -c ls extra",
      "/bin/bash -c 'ls",
      "/bin/bash -c ",
      "/bin/bash -x -c ls",
    ])
      expect(readableCommand(command)).toBe(command);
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
  require("node:fs").appendFileSync(${JSON.stringify(join(dir, "claude.log"))}, line + "\\n");
  say({ type: "system", subtype: "init", session_id: "sess-fake-1" });
  say({ type: "assistant", message: { model: "claude-test", content: [{ type: "text", text: "claude resumed=" + resumed }] } });
  say({ type: "result", subtype: "success", session_id: "sess-fake-1", duration_ms: 1, num_turns: 1 });
});
`,
  );
}

describe("the runner switching between the CLIs", () => {
  function runner(scenario: Scenario = {}, permission: string | undefined = "edit") {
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
    send({ mode: "draft", permission, provider: "claude", command: claude, args: [], env: {} });
    const of = (type: string) => said.filter((event) => event["type"] === type);
    const answers = () => of("assistant_text").map((e) => e["text"]);
    const toCodex = () => {
      send({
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

  it("gives each CLI what Holt put before a message as it is, in one text with the message", async () => {
    const text = firstMessageAfterSwitch();
    const r = runner();
    r.send({ type: "user_message", text });
    await until(() => r.of("result").length === 1);
    const claude = readFileSync(join(r.dir, "claude.log"), "utf8").trim().split("\n");
    expect(claude.map((line) => (JSON.parse(line) as Line)["message"])).toEqual([
      { role: "user", content: text },
    ]);
    r.toCodex();
    r.send({ type: "user_message", text });
    await until(() => r.of("result").length === 2);
    const turns = received(r.dir).filter((m) => m["method"] === "turn/start");
    expect(turns).toHaveLength(1);
    expect((turns[0]?.["params"] as Line)["input"]).toMatchObject([{ type: "text", text }]);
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
