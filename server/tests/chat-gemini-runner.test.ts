/**
 * The runner's Gemini (Antigravity `agy acp`) driver against a fake `agy` CLI and
 * a fake guard, plus provider/config/usage/migration checks. The real CLI is not run.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import {
  chatInitialPrompt,
  chatKind,
  chatLaunch,
  deniedFlags,
  loadProviders,
} from "../src/sessions/providers.js";
import { limitProviderOf } from "../src/arena/store.js";
import { createArenaAgentRunner } from "../src/arena/agent-runner.js";
import { loadPriceCatalog, priceForRecord } from "../src/usage/prices.js";
import { firstMessageAfterSwitch } from "./fixtures/long-chat.js";
import { makeTempDir } from "./helpers.js";

const AGENT_RUNNER = fileURLToPath(new URL("../../agent-runner", import.meta.url));

type Line = Record<string, unknown>;

interface Driver {
  start: (run?: object) => Promise<{ resumed: boolean }>;
  handle: (message: object) => void;
  stop: () => Promise<void>;
  setPermission: (level: string) => { level: string; queued: boolean };
  resumeId: string | undefined;
}

interface GeminiModule {
  createGeminiDriver: (config: object, host: object, paths?: object) => Driver;
  ACP_ARGS: string[];
  NOT_SIGNED_IN: string;
  parseGeminiConfig: (
    configOptions: unknown,
    legacyModels: unknown,
  ) => {
    models: Array<{ id: string; display_name: string; supported_efforts: string[] }>;
    supportedEfforts: string[];
    currentModel?: string;
    currentEffort?: string;
  };
  extractTurnUsage: (result: unknown) =>
    | {
        input_tokens: number;
        cache_read_tokens: number;
        output_tokens: number;
        reasoning_tokens: number;
      }
    | undefined;
  classifyToolCall: (
    toolCall: unknown,
    cwd: string,
  ) => { kind: string; request: Record<string, unknown> };
}

const gemini = (await import(
  pathToFileURL(join(AGENT_RUNNER, "chat-gemini.mjs")).href
)) as GeminiModule;

const executable = (path: string, content: string) => {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
};

const fakeGuard = (dir: string, { allowAll = false, broken = false } = {}) =>
  executable(
    join(dir, "run-guard"),
    broken
      ? `#!/bin/sh\necho 'guard failed' >&2\nexit 2\n`
      : allowAll
        ? `#!/bin/sh\nexit 0\n`
        : `#!/bin/sh\nif grep -q 'git push'; then echo 'Blocked by the test guard' >&2; exit 2; fi\n`,
  );

interface Scenario {
  authError?: boolean;
  resumeFails?: boolean;
  loadOnlyNoSessionId?: boolean;
  replayOnLoad?: boolean;
  rejectEffort?: string;
  legacyModels?: { availableModels: Array<{ modelId: string; name: string }> };
  badProtocol?: boolean;
  turnUsage?: boolean;
  asks?: object;
}

function fakeAgy(dir: string, scenario: Scenario = {}): string {
  return executable(
    join(dir, "agy"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const scenario = ${JSON.stringify(scenario)};
const log = ${JSON.stringify(join(dir, "agy.log"))};
fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
const say = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let currentSessionId = "agy-sess-1";
const notify = (update) => say({ method: "session/update", params: { sessionId: currentSessionId, update } });
const configOptions = [
  {
    id: "model",
    category: "model",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon", description: "Frontier model" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon", description: "Deep reasoning" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "none", name: "None" },
    ],
  },
  {
    id: "mode",
    category: "mode",
    currentValue: "auto",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];

let pendingPromptId = null;
let pendingToolCall = null;

function finishPrompt(text) {
  if (pendingPromptId === null) return;
  const id = pendingPromptId;
  pendingPromptId = null;
  if (text) notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const result = { stopReason: "end_turn" };
  if (scenario.turnUsage) {
    result._meta = {
      antigravity: {
        turnUsage: {
          inputTokens: 1200,
          cachedReadTokens: 300,
          outputTokens: 450,
          thoughtTokens: 100,
        },
      },
    };
  }
  say({ id, result });
}

function askPermission(toolCall) {
  pendingToolCall = toolCall;
  notify({ sessionUpdate: "tool_call", ...toolCall });
  say({
    id: 900,
    method: "session/request_permission",
    params: {
      sessionId: currentSessionId,
      toolCall,
      options: [
        { optionId: "opt-allow-always", kind: "allow_always", name: "Allow Always" },
        { optionId: "opt-allow-once", kind: "allow_once", name: "Allow Once" },
        { optionId: "opt-reject-once", kind: "reject_once", name: "Reject" },
      ],
    },
  });
}

require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync(log, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    // Response to session/request_permission
    if (msg.id === 900 && pendingToolCall) {
      const outcome = msg.result?.outcome;
      const allowed = outcome?.outcome === "selected" && outcome?.optionId === "opt-allow-once";
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: pendingToolCall.toolCallId,
        status: allowed ? "completed" : "cancelled",
        rawOutput: allowed ? "ok" : "denied",
      });
      pendingToolCall = null;
      finishPrompt(allowed ? "ran tool" : "tool refused");
    }
    return;
  }
  const reply = (result) => say({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: scenario.badProtocol ? 99 : 1,
        agentInfo: { name: "Fake Antigravity ACP", version: "1.6.3" },
      });
    case "session/resume":
      if (scenario.resumeFails || scenario.loadOnlyNoSessionId)
        return say({ id: msg.id, error: { code: -32001, message: "not found" } });
      currentSessionId = msg.params.sessionId;
      return reply({ sessionId: currentSessionId, configOptions });
    case "session/load":
      if (scenario.resumeFails) return say({ id: msg.id, error: { code: -32001, message: "not found" } });
      currentSessionId = msg.params.sessionId;
      if (scenario.replayOnLoad) {
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed text" } });
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "old-tc",
          kind: "read",
          name: "view_file",
          rawInput: { AbsolutePath: "/tmp/old.txt" },
        });
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "old-tc",
          status: "completed",
          rawOutput: "old",
        });
      }
      return reply(
        scenario.loadOnlyNoSessionId
          ? { configOptions }
          : { sessionId: msg.params.sessionId, configOptions },
      );
    case "session/new":
      if (scenario.authError) return say({ id: msg.id, error: { code: -32000, message: "Please sign in" } });
      return reply({
        sessionId: "agy-sess-1",
        configOptions,
        ...(scenario.legacyModels ? { models: scenario.legacyModels } : {}),
      });
    case "session/set_config_option":
      if (
        scenario.rejectEffort &&
        msg.params.configId === "thought_level" &&
        msg.params.value === scenario.rejectEffort
      ) {
        return say({ id: msg.id, error: { code: -32602, message: "effort not supported" } });
      }
      return reply({ configOptions });
    case "session/cancel":
      if (pendingPromptId !== null) {
        const id = pendingPromptId;
        pendingPromptId = null;
        say({ id, result: { stopReason: "cancelled" } });
      }
      return;
    case "session/prompt": {
      pendingPromptId = msg.id;
      const text = msg.params.prompt[0]?.text ?? "";
      if (text === "hello") {
        notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking carefully" } });
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } });
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "there" } });
        return finishPrompt("");
      }
      if (text.startsWith("cmd:")) {
        return askPermission({
          toolCallId: "tc-1",
          kind: "execute",
          name: "run_command",
          title: text.slice(4),
          rawInput: { CommandLine: text.slice(4), Cwd: process.cwd() },
        });
      }
      if (text.startsWith("edit:")) {
        return askPermission({
          toolCallId: "tc-2",
          kind: "edit",
          name: "write_to_file",
          title: "Write file",
          rawInput: { TargetFile: text.slice(5) },
          content: [{ type: "diff", path: text.slice(5), oldText: "old", newText: "new" }],
        });
      }
      if (text.startsWith("read:")) {
        return askPermission({
          toolCallId: "tc-3",
          kind: "read",
          name: "view_file",
          title: "Read file",
          rawInput: { AbsolutePath: text.slice(5) },
        });
      }
      if (text === "ask") {
        return askPermission({ toolCallId: "tc-4", kind: "other", name: "ask_user", rawInput: scenario.asks });
      }
      if (text === "late-tool") {
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "tc-late",
          status: "pending",
          name: "write_to_file",
        });
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-late",
          status: "in_progress",
          name: "write_to_file",
          rawInput: { TargetFile: "a.ts" },
          content: [{ type: "diff", path: "a.ts", oldText: "1", newText: "2" }],
        });
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "tc-late",
          name: "write_to_file",
          rawInput: { TargetFile: "a.ts" },
        });
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-late",
          status: "completed",
          rawOutput: "done",
        });
        return finishPrompt("updated");
      }
      return finishPrompt("echo: " + text);
    }
    default:
      return say({ id: msg.id, error: { code: -32601, message: "unknown method" } });
  }
});
`,
  );
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

async function startDriver(
  dir: string,
  options: {
    mode?: "draft" | "pair" | "own";
    permission?: "read" | "edit" | "full";
    scenario?: Scenario;
    guardOpts?: { allowAll?: boolean; broken?: boolean };
    env?: Record<string, string>;
    resume?: string;
    model?: string;
    effort?: string;
    arena?: object;
  } = {},
) {
  const command = fakeAgy(dir, options.scenario);
  const guard = fakeGuard(dir, options.guardOpts);
  const events: Line[] = [];
  const driver = gemini.createGeminiDriver(
    {
      command,
      provider: "gemini",
      mode: options.mode ?? "draft",
      permission: options.permission ?? "edit",
      env: options.env ?? {},
    },
    {
      brokered: false,
      emit: (event: Line) => events.push(event),
      gone: () => undefined,
      ...(options.arena ? { arena: options.arena } : {}),
    },
    { guard },
  );
  cleanup.push(() => driver.stop());
  const started = await driver.start({
    announce: true,
    ...(options.resume ? { resume: options.resume } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
  });
  return { driver, events, started, logPath: join(dir, "agy.log") };
}

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

describe("agent-runner/chat-gemini.mjs", () => {
  it("refuses to start when the guard fails or lets git push pass", async () => {
    const dir = makeTempDir();
    await expect(startDriver(dir, { guardOpts: { broken: true } })).rejects.toThrow(
      /guard is not working/,
    );
    await expect(startDriver(dir, { guardOpts: { allowAll: true } })).rejects.toThrow(
      /guard is not working/,
    );
  });

  it("gives the CLI what Holt put before a message as it is, in one text with the message", async () => {
    const text = firstMessageAfterSwitch();
    const { driver, events, logPath } = await startDriver(makeTempDir());
    driver.handle({ type: "user_message", text });
    await waitFor(() => events.some((e) => e.type === "result"));
    const prompts = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
      .filter(({ method }) => method === "session/prompt");
    expect(prompts.map(({ params }) => params?.prompt)).toEqual([[{ type: "text", text }]]);
  });

  it.each([
    ["a list of questions", { questions: [{ question: "Which?" }, { question: "How?" }] }, 2],
    ["one question", { question: "Which?" }, 1],
  ])("gives %s Arena's scripted answer, as the next prompt", async (_, asks, count) => {
    const questions = vi.fn();
    const { driver, events, logPath } = await startDriver(makeTempDir(), {
      permission: "full",
      scenario: { asks },
      arena: { answer: "Use your best judgment.", questions, stopped: vi.fn() },
    });
    driver.handle({ type: "user_message", text: "ask" });
    await waitFor(() => events.some((e) => e.type === "result"));
    expect(questions).toHaveBeenCalledExactlyOnceWith(count);
    expect(events.some((e) => e.type === "permission_request")).toBe(false);
    expect(readFileSync(logPath, "utf8")).toContain('"text":"Use your best judgment."');
  });

  it("gives an Arena agent no further prompt after a refusal", async () => {
    const { driver, events, logPath } = await startDriver(makeTempDir(), {
      permission: "full",
      arena: { answer: "", questions: vi.fn(), stopped: vi.fn() },
    });
    // Another prompt would make this agent ask again, and its run go on for ever.
    const command = "cmd:sudo reboot";
    const answered = new Set<unknown>();
    driver.handle({ type: "user_message", text: command });
    await waitFor(() => {
      for (const { type, id } of events) {
        if (type !== "permission_request" || answered.has(id)) continue;
        answered.add(id);
        driver.handle({ type: "permission_response", id, allow: false, message: command });
      }
      return events.some((e) => e.type === "result");
    });
    expect(answered.size).toBe(1);
    const prompts = readFileSync(logPath, "utf8").match(/"session\/prompt"/g);
    expect(prompts).toHaveLength(1);
  });

  it("reports a clear sign-in message on auth error", async () => {
    const dir = makeTempDir();
    await expect(startDriver(dir, { scenario: { authError: true } })).rejects.toThrow(
      /agy login --no-browser/,
    );
  });

  it("forces default mode, streams text and thinking, lists models, and records turn usage", async () => {
    const dir = makeTempDir();
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    cleanup.push(() => {
      process.env.HOME = prevHome;
    });

    const { driver, events, logPath } = await startDriver(dir, {
      scenario: { turnUsage: true },
      env: { HOLT_SESSION_ID: "holt-1234abcd" },
    });

    driver.handle({ type: "initialize" });
    const modelsEvent = events.find((e) => e.type === "models") as
      { models: Array<{ id: string; supported_efforts: string[] }> } | undefined;
    expect(modelsEvent?.models.map((m) => m.id)).toEqual([
      "default",
      "gemini-4-neon",
      "gemini-4-carbon",
    ]);
    expect(modelsEvent?.models[1]?.supported_efforts).toEqual(["low", "medium", "high"]);

    driver.handle({ type: "user_message", text: "hello" });
    await waitFor(() => events.some((e) => e.type === "result"));

    expect(events.filter((e) => e.type === "assistant_delta").map((e) => e.text)).toEqual([
      "Hi ",
      "there",
    ]);
    expect(events).toContainEqual({
      type: "assistant_thinking_summary",
      summary: "Thinking carefully",
    });
    expect(events).toContainEqual({
      type: "assistant_text",
      text: "Hi there",
      model: "gemini-4-neon",
    });

    const logLines = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logLines[0]).toEqual({ argv: gemini.ACP_ARGS });
    expect(
      logLines.some(
        (l) =>
          l.method === "session/set_config_option" &&
          (l.params as { configId?: string; value?: string })?.configId === "mode" &&
          (l.params as { value?: string })?.value === "default",
      ),
    ).toBe(true);

    const usageFile = join(fakeHome, ".gemini", "holt-usage", "holt-1234abcd.jsonl");
    expect(existsSync(usageFile)).toBe(true);
    const usageLine = JSON.parse(readFileSync(usageFile, "utf8").trim()) as Record<string, unknown>;
    expect(usageLine).toMatchObject({
      provider: "gemini",
      model: "gemini-4-neon",
      input_tokens: 1200,
      cache_read_tokens: 300,
      output_tokens: 450,
      reasoning_tokens: 100,
    });
  });

  it("blocks git push with Holt guard at Full access and never picks allow_always", async () => {
    const dir = makeTempDir();
    const { driver, events, logPath } = await startDriver(dir, { permission: "full" });
    driver.handle({ type: "user_message", text: "cmd:git push origin main" });
    await waitFor(() => events.some((e) => e.type === "result"));

    expect(events.some((e) => e.type === "tool_use" && e.name === "Holt guard")).toBe(true);
    expect(events.some((e) => e.type === "permission_request")).toBe(false);
    const logText = readFileSync(logPath, "utf8");
    expect(logText).toContain("opt-reject-once");
    expect(logText).not.toContain("opt-allow-always");
    expect(logText).not.toContain("opt-allow-once");
  });

  it("enforces Read only, Can edit, Full access, and own mode accurately", async () => {
    const dir = makeTempDir();
    const targetFile = join(process.cwd(), "src-test-file.ts");

    // 1. Read only allows read + read-only command, refuses writes
    const readRun = await startDriver(dir, { permission: "read" });
    readRun.driver.handle({ type: "user_message", text: `read:${targetFile}` });
    await waitFor(() => readRun.events.some((e) => e.type === "result"));
    expect(readRun.events.some((e) => e.type === "assistant_text" && e.text === "ran tool")).toBe(
      true,
    );

    const readWrite = await startDriver(makeTempDir(), { permission: "read" });
    readWrite.driver.handle({ type: "user_message", text: `edit:${targetFile}` });
    await waitFor(() => readWrite.events.some((e) => e.type === "result"));
    expect(
      readWrite.events.some((e) => e.type === "assistant_text" && e.text === "tool refused"),
    ).toBe(true);

    // 2. Can edit (draft) auto-allows edit inside clone, asks owner for npm publish
    const editRun = await startDriver(makeTempDir(), { mode: "draft", permission: "edit" });
    editRun.driver.handle({ type: "user_message", text: `edit:${targetFile}` });
    await waitFor(() => editRun.events.some((e) => e.type === "result"));
    expect(editRun.events.some((e) => e.type === "assistant_text" && e.text === "ran tool")).toBe(
      true,
    );
    expect(editRun.events.some((e) => e.type === "permission_request")).toBe(false);

    const publishRun = await startDriver(makeTempDir(), { mode: "draft", permission: "edit" });
    publishRun.driver.handle({ type: "user_message", text: "cmd:npm publish" });
    await waitFor(() => publishRun.events.some((e) => e.type === "permission_request"));
    const req = publishRun.events.find((e) => e.type === "permission_request") as {
      id: string;
      tool: string;
    };
    expect(req.tool).toBe("Bash");
    publishRun.driver.handle({ type: "permission_response", id: req.id, allow: true });
    await waitFor(() => publishRun.events.some((e) => e.type === "result"));
    expect(
      publishRun.events.some((e) => e.type === "assistant_text" && e.text === "ran tool"),
    ).toBe(true);
    expect(readFileSync(publishRun.logPath, "utf8")).not.toContain("opt-allow-always");

    // 3. Own mode refuses edits even at edit level
    const ownRun = await startDriver(makeTempDir(), { mode: "own", permission: "edit" });
    ownRun.driver.handle({ type: "user_message", text: `edit:${targetFile}` });
    await waitFor(() => ownRun.events.some((e) => e.type === "result"));
    expect(
      ownRun.events.some((e) => e.type === "assistant_text" && e.text === "tool refused"),
    ).toBe(true);

    // 4. Read only refuses secret-reading shell commands that askReason flags
    const secretCmdRun = await startDriver(makeTempDir(), { permission: "read" });
    secretCmdRun.driver.handle({ type: "user_message", text: "cmd:cat ~/.codex/auth.json" });
    await waitFor(() => secretCmdRun.events.some((e) => e.type === "result"));
    expect(
      secretCmdRun.events.some((e) => e.type === "assistant_text" && e.text === "tool refused"),
    ).toBe(true);
    expect(secretCmdRun.events.some((e) => e.type === "permission_request")).toBe(false);

    const envCmdRun = await startDriver(makeTempDir(), { permission: "read" });
    envCmdRun.driver.handle({ type: "user_message", text: "cmd:jq -n env" });
    await waitFor(() => envCmdRun.events.some((e) => e.type === "result"));
    expect(
      envCmdRun.events.some((e) => e.type === "assistant_text" && e.text === "tool refused"),
    ).toBe(true);
  });

  it("handles ACP session/load without sessionId, suppresses replayed history, and steers on Deny with message", async () => {
    const dir = makeTempDir();
    const { driver, events, started } = await startDriver(dir, {
      resume: "acp-load-id",
      scenario: { loadOnlyNoSessionId: true, replayOnLoad: true },
    });
    expect(started.resumed).toBe(true);
    expect(driver.resumeId).toBe("acp-load-id");
    expect(events.some((e) => e.type === "assistant_delta" || e.type === "tool_use")).toBe(false);

    driver.handle({ type: "user_message", text: "cmd:npm publish" });
    await waitFor(() => events.some((e) => e.type === "permission_request"));
    const req = events.find((e) => e.type === "permission_request") as { id: string };
    driver.handle({
      type: "permission_response",
      id: req.id,
      allow: false,
      message: "Run pnpm test instead",
    });
    await waitFor(() => events.some((e) => e.type === "result"));
    expect(
      events.some(
        (e) =>
          e.type === "assistant_text" &&
          typeof e.text === "string" &&
          e.text.includes("The owner refused that and said: Run pnpm test instead"),
      ),
    ).toBe(true);
  });

  it("preserves per-model supported_efforts on startup, rolls back partial model switch, handles late tool_call_update, and uses unique dedupe_id across resumes", async () => {
    const dir = makeTempDir();
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    cleanup.push(() => {
      process.env.HOME = prevHome;
    });

    const legacyModels = {
      availableModels: [
        { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      ],
    };
    const { driver, events, logPath } = await startDriver(dir, {
      model: "gemini-4-neon",
      effort: "high",
      scenario: { legacyModels, rejectEffort: "low", turnUsage: true },
      env: { HOLT_SESSION_ID: "holt-abcd1234" },
    });
    driver.handle({ type: "initialize" });
    const modelsEvent = events.find((e) => e.type === "models") as {
      models: Array<{ id: string; supported_efforts: string[] }>;
    };
    expect(modelsEvent.models.find((m) => m.id === "gemini-4-neon")?.supported_efforts).toEqual([
      "low",
      "high",
    ]);
    expect(modelsEvent.models.find((m) => m.id === "gemini-4-carbon")?.supported_efforts).toEqual(
      [],
    );

    // Partial failure on effort rolls back model in agy
    driver.handle({
      type: "set_model_choice",
      provider: "gemini",
      model: "gemini-4-carbon",
      effort: "low",
    });
    await waitFor(() => events.some((e) => e.type === "model_rejected"));
    const logLines = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const modelChanges = logLines
      .filter(
        (l) =>
          l.method === "session/set_config_option" &&
          (l.params as { configId?: string })?.configId === "model",
      )
      .map((l) => (l.params as { value?: string })?.value);
    expect(modelChanges.at(-1)).toBe("gemini-4-neon");

    // Deferred pending tool_call emits single tool_use with late diff + ignores duplicate tool_call
    driver.handle({ type: "user_message", text: "late-tool" });
    await waitFor(() => events.some((e) => e.type === "result"));
    const toolUses = events.filter((e) => e.type === "tool_use" && e.id === "tc-late");
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]?.diff).toContain("+2");

    // Classify array-form CommandLine and uppercase currentEffort
    const arrCall = gemini.classifyToolCall(
      { name: "run_command", rawInput: { CommandLine: ["bash", "-lc", "echo hi"] } },
      process.cwd(),
    );
    expect(arrCall.kind).toBe("command");
    expect(arrCall.request.command).toBe("echo hi");
    // Its list of steps does nothing. Only that exact call is one.
    const kindOf = (name: string, rawInput: object) =>
      gemini.classifyToolCall({ name, rawInput }, process.cwd()).kind;
    const steps = [{ status: "pending", title: "Read the project" }];
    expect(kindOf("update_steps", { steps })).toBe("plan");
    expect(kindOf("update_steps", { steps, Path: "/etc/x" })).toBe("other");
    expect(kindOf("update_steps", { steps, command: "ls" })).toBe("command");
    expect(kindOf("new_tool", { steps })).toBe("other");
    expect(kindOf("search_web", { query: "semver" })).toBe("web");
    expect(kindOf("search_web", { query: "semver", Path: "/etc/x" })).toBe("other");
    const parsed = gemini.parseGeminiConfig(
      [{ id: "thought_level", category: "thought_level", currentValue: "HIGH", options: [] }],
      undefined,
    );
    expect(parsed.currentEffort).toBe("high");

    // Second resumed driver writes distinct dedupe_id to same JSONL
    const resumedRun = await startDriver(makeTempDir(), {
      resume: "agy-sess-1",
      scenario: { turnUsage: true },
      env: { HOLT_SESSION_ID: "holt-abcd1234" },
    });
    resumedRun.driver.handle({ type: "user_message", text: "hello" });
    await waitFor(() => resumedRun.events.some((e) => e.type === "result"));
    const usageFile = join(fakeHome, ".gemini", "holt-usage", "holt-abcd1234.jsonl");
    const usageLines = readFileSync(usageFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { dedupe_id: string });
    expect(usageLines).toHaveLength(2);
    expect(usageLines[0]?.dedupe_id).not.toBe(usageLines[1]?.dedupe_id);
  });

  it("supports model/effort changes and resumes sessions", async () => {
    const dir = makeTempDir();
    const { driver, events, started } = await startDriver(dir, { resume: "prev-session-1234" });
    expect(started.resumed).toBe(true);
    expect(driver.resumeId).toBe("prev-session-1234");

    driver.handle({
      type: "set_model_choice",
      provider: "gemini",
      model: "gemini-4-carbon",
      effort: "high",
    });
    await waitFor(() => events.some((e) => e.type === "model_applied"));
    expect(events).toContainEqual({
      type: "model_applied",
      provider: "gemini",
      model: "gemini-4-carbon",
      effort: "high",
    });

    driver.handle({
      type: "set_model_choice",
      provider: "gemini",
      model: "nonexistent-model",
      effort: null,
    });
    await waitFor(() => events.some((e) => e.type === "model_rejected"));
  });

  it("switches into Gemini via runner.mjs", async () => {
    const dir = makeTempDir();
    const agyBin = fakeAgy(dir);
    const guardBin = fakeGuard(dir);
    // Validate refusal checks on runner.mjs directly for agy
    const runnerMod = (await import(pathToFileURL(join(AGENT_RUNNER, "runner.mjs")).href)) as {
      refusal: (config: object) => string | undefined;
    };
    expect(
      runnerMod.refusal({
        mode: "draft",
        command: agyBin,
        args: [],
        env: {},
        provider: "gemini",
      }),
    ).toBeUndefined();
    expect(
      runnerMod.refusal({
        mode: "draft",
        command: agyBin,
        args: ["--mode", "auto"],
        env: {},
        provider: "gemini",
      }),
    ).toBe("a Gemini chat takes no arguments");
    expect(
      runnerMod.refusal({
        mode: "draft",
        command: agyBin,
        args: [],
        env: {},
        provider: "claude",
      }),
    ).toBe("unknown provider");
    // Ensure fake guard exists for cleanliness
    expect(existsSync(guardBin)).toBe(true);
    // Also spawn runner.mjs with an invalid command to verify error message includes agy
    const proc: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [join(AGENT_RUNNER, "runner.mjs")],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const lines: Line[] = [];
    createInterface({ input: proc.stdout }).on("line", (l) => lines.push(JSON.parse(l) as Line));
    proc.stdin.write(
      `${JSON.stringify({ mode: "draft", command: "unknown-cli", args: [], env: {} })}\n`,
    );
    proc.stdin.end();
    await new Promise<void>((res) => proc.once("close", () => res()));
    expect(lines[0]).toMatchObject({ type: "error", message: "not the claude, codex or agy CLI" });
  });
});

describe("Gemini server, Arena, pricing, and migration integration", () => {
  it("wires providers, denied flags, model registry, Arena, and pricing for Gemini", () => {
    const providers = loadProviders({
      gemini: {
        argv: ["/opt/holt/agent-cli/bin/agy"],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
    });
    const gem = providers.get("gemini")!;
    expect(chatKind(gem)).toBe("gemini");
    expect(chatLaunch(gem)).toEqual({
      ok: true,
      kind: "gemini",
      command: "/opt/holt/agent-cli/bin/agy",
      args: [],
    });
    expect(chatInitialPrompt(gem, "org/repo#42")).toContain("org/repo#42");
    expect(
      deniedFlags(["agy", "--mode", "auto", "--mode=accept-edits", "-i", "--remote-control"]),
    ).toEqual(["--mode auto", "--mode=accept-edits", "-i", "--remote-control"]);
    expect(limitProviderOf("gemini")).toBe("gemini");
    expect(limitProviderOf("antigravity-main")).toBe("gemini");

    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const registry = new ChatModelRegistry(db, providers);
      const listed = registry.providers("draft");
      expect(listed).toHaveLength(1);
      expect(listed[0]?.label).toBe("Gemini");
      expect(listed[0]?.models.some((m) => m.id === "gemini-4-neon")).toBe(true);

      // Verify migration 0033 permits 'gemini' across usage and limit tables and triggers work
      db.prepare(
        "INSERT INTO usage_events (ts, provider, model, native_session_id, dedupe_id, input_tokens, output_tokens) " +
          "VALUES (1700000000000, 'gemini', 'gemini-4-neon', 's1', 'd1', 1000, 500)",
      ).run();
      db.prepare(
        "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, resets_at, window_minutes) " +
          "VALUES (1700000000000, 'gemini', 'manual', '5h', 25, 1700018000, 300)",
      ).run();
      db.prepare(
        "INSERT INTO plans (provider, effective_date, name, price_usd) VALUES ('gemini', '2026-12-01', 'AI Ultra', 250)",
      ).run();
      expect(
        db.prepare("SELECT revision FROM usage_revisions WHERE provider = 'gemini'").get(),
      ).toEqual({ revision: 1 });
      expect(
        db.prepare("SELECT revision FROM limit_snapshot_revisions WHERE provider = 'gemini'").get(),
      ).toEqual({ revision: 1 });

      // Verify Arena accepts gemini recipes
      const arena = createArenaAgentRunner({
        providers,
        launch: () => {
          throw new Error("not run");
        },
      });
      expect(
        arena.unavailable({
          schema_version: 1,
          id: "gem-1",
          version: 1,
          name: "Gemini 4 Neon",
          tool: "gemini",
          provider_account: "gemini",
          model: "gemini-4-neon",
          effort: "high",
          skill_files: [],
          helper_agents: [],
          created_at: "2026-12-25T00:00:00.000Z",
          content_hash: "a".repeat(64),
        }),
      ).toBeNull();
    } finally {
      db.close();
    }

    // Verify Gemini pricing in prices/models.toml
    const catalog = loadPriceCatalog();
    const priced = priceForRecord(catalog, {
      ts: Date.parse("2026-12-25T12:00:00Z"),
      provider: "gemini",
      model: "gemini-4-neon",
      service_tier: "standard",
      input_tokens: 1_000_000,
      cache_read_tokens: 1_000_000,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 1_000_000,
      reasoning_tokens: 0,
      web_search_requests: 0,
    });
    expect(priced.priceStatus).toBe("known");
    expect(priced.costUsd).toBeCloseTo(18.3, 6);
  });

  it("narrows per-model efforts from legacyModels and avoids double-counting thoughtTokens", () => {
    const parsed = gemini.parseGeminiConfig(
      [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini Neon" },
            { value: "gemini-4-carbon", name: "Gemini Carbon" },
            { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
      {
        availableModels: [
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-neon-medium" },
          { modelId: "gemini-4-neon-high" },
          { modelId: "gemini-4-neon-xhigh" },
          { modelId: "gemini-4-carbon-low" },
          { modelId: "gemini-4-carbon-medium" },
          { modelId: "gemini-4-carbon-high" },
          { modelId: "gemini-pro-orchestrator" },
        ],
      },
    );
    expect(parsed.models.find((m) => m.id === "gemini-4-neon")?.supported_efforts).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(parsed.models.find((m) => m.id === "gemini-4-carbon")?.supported_efforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(
      parsed.models.find((m) => m.id === "gemini-pro-orchestrator")?.supported_efforts,
    ).toEqual([]);

    // Antigravity's outputTokens already includes thoughtTokens (totalTokens = input + cached + output).
    const usage = gemini.extractTurnUsage({
      usage: {
        inputTokens: 4581,
        cachedReadTokens: 20152,
        outputTokens: 254,
        thoughtTokens: 181,
        totalTokens: 24987,
      },
    });
    expect(usage).toMatchObject({
      input_tokens: 4581,
      cache_read_tokens: 20152,
      output_tokens: 73,
      reasoning_tokens: 181,
    });
  });
});
