/**
 * Tests for chat model/effort discovery, strict validation, persistence,
 * once-only opening prompt, partial streaming, and --resume restart through
 * the real agent-runner/runner.mjs.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import { createChatLauncher } from "../src/chat/process.js";
import { ChatService } from "../src/chat/service.js";
import { createLogger } from "../src/logger.js";
import type { SessionManager } from "../src/sessions/manager.js";
import { loadProviders } from "../src/sessions/providers.js";
import type { ChatViewer } from "../src/chat/service.js";
import { FakeChatLauncher, type FakeChatProcess } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";
import { KEY, withSessions } from "./session-helpers.js";
import { FakeSink } from "./terminal-helpers.js";

const OWNER = { actor: "owner:phone" };
const RUNNER = fileURLToPath(new URL("../../agent-runner/runner.mjs", import.meta.url));

const PROVIDERS = {
  claude: {
    argv: ["claude"],
    prompt: "/contribute {key}",
    supports_read_only: true,
    read_only_args: ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"],
  },
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A chat of a `pair` item on a fake runner, with one viewer attached. */
async function withPairChat(
  test: (chat: {
    service: ChatService;
    models: ChatModelRegistry;
    launcher: FakeChatLauncher;
    proc: FakeChatProcess;
    id: string;
    sink: FakeSink;
    viewer: ChatViewer;
    manager: () => SessionManager;
    join: (sink: FakeSink) => Promise<ChatViewer>;
  }) => Promise<void> | void,
  options: { switchTimeoutMs?: number } = {},
): Promise<void> {
  await withSessions(async (s) => {
    s.addItem(KEY, { mode: "pair" });
    const launcher = new FakeChatLauncher();
    const models = new ChatModelRegistry(s.h.db, loadProviders(PROVIDERS));
    const saved = { model: "sonnet", effort: "high" as const };
    models.saveLastChoice({ provider: "claude", ...saved });
    const service = new ChatService({
      db: s.h.db,
      launcher,
      audit: createAudit({ db: s.h.db, logger: createLogger("error") }),
      models,
      ...options,
      sessions: {
        get: (id) => manager.get(id),
        attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
        detachViewer: (id, viewer) => {
          manager.detachViewer(id, viewer);
        },
      },
    });
    const manager: SessionManager = s.restart({ chat: service, chatModels: models });
    const started = await manager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
    if (!started.ok) throw new Error(started.error);
    const id = started.session.id;
    // A pair chat starts no runner until somebody watches it.
    expect(started.session).toMatchObject({ status: "pending_attach", ...saved });
    expect(launcher.processes).toHaveLength(0);
    const join = async (sink: FakeSink) => {
      const opened = await service.open({
        sessionId: id,
        sink,
        deviceLabel: "phone",
        peer: "100.64.0.2",
      });
      if (!opened.ok) throw new Error(opened.reason);
      return opened.viewer;
    };
    const sink = new FakeSink();
    const viewer = await join(sink);
    await test({
      service,
      models,
      launcher,
      proc: launcher.last,
      id,
      sink,
      viewer,
      manager: () => manager,
      join,
    });
    await manager.stop(id, OWNER);
  });
}

const PROMPT = { type: "user_message", text: `/contribute ${KEY}` };
const endTurn = (proc: FakeChatProcess) => {
  proc.say({ type: "status", state: "idle" });
  proc.say({ type: "result", duration: 100, turns: 1 });
};

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("chat model catalog, validation, and persistence", () => {
  it("excludes non-chat providers, prefers CLI models over config and defaults, and validates strictly", async () => {
    await withSessions(async (s) => {
      const providers = loadProviders({
        claude: {
          argv: ["claude"],
          prompt: "/contribute {key}",
          supports_read_only: true,
          read_only_args: ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"],
          models: [
            {
              id: "sonnet",
              display_name: "Configured Sonnet",
              supported_efforts: ["low", "medium", "high"],
              overflow: false,
            },
          ],
          default_model: "sonnet",
          default_effort: "medium",
        },
        codex: {
          argv: ["codex"],
          prompt: "",
          supports_read_only: false,
          read_only_args: [],
        },
      });
      const registry = new ChatModelRegistry(s.h.db, providers);

      // Codex is offered before its first chat, with its own configured model.
      expect(registry.providers().map((p) => p.provider)).toEqual(["claude", "codex"]);
      expect(registry.providers()[1]).toMatchObject({
        label: "Codex",
        source: "default",
        default_model: "default",
      });
      expect(registry.providers()[1]?.unavailable).toBeUndefined();
      // Only an own chat may not use it, and the list says why.
      expect(registry.providers("own")[1]?.unavailable).toContain("own mode");
      expect(registry.providers("pair")[1]?.unavailable).toBeUndefined();
      expect(registry.providers()[0]).toMatchObject({
        provider: "claude",
        source: "config",
        default_model: "sonnet",
        default_effort: "medium",
      });

      // Updating from CLI overrides config and persists across a fresh registry instance.
      registry.updateCliModels("claude", [
        {
          id: "opus",
          display_name: "Opus 5.5",
          supported_efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          id: "claude-opus-4-6",
          display_name: "Opus 4.6",
          supported_efforts: ["low", "medium", "high", "max"],
        },
        {
          id: "claude-haiku-4-5-20251001",
          display_name: "Haiku 4.5",
          supported_efforts: [],
        },
      ]);

      const reloaded = new ChatModelRegistry(s.h.db, providers);
      expect(reloaded.providers()[0]?.source).toBe("cli");
      expect(reloaded.providers()[0]?.models.map((m) => m.id)).toEqual([
        "opus",
        "claude-opus-4-6",
        "claude-haiku-4-5-20251001",
      ]);

      // A model the list does not hold is refused, whatever its name looks like.
      expect(reloaded.validateChoice({ provider: "claude", model: "gpt-5" })).toEqual({
        ok: false,
        error: "that model is not offered",
      });
      // The configured default stays valid though the CLI lists it under another id.
      expect(reloaded.validateChoice({ provider: "claude", model: "sonnet" }).ok).toBe(true);

      // Strict validation checks.
      expect(reloaded.validateChoice({ provider: "codex", model: "o3", effort: "low" }).ok).toBe(
        false,
      );
      expect(
        reloaded.validateChoice({
          provider: "claude",
          model: "--dangerously-skip-permissions",
          effort: "low",
        }).ok,
      ).toBe(false);
      expect(
        reloaded.validateChoice({ provider: "claude", model: "opus", effort: "turbo" }).ok,
      ).toBe(false);
      // Unsupported effort for specific model is rejected.
      expect(
        reloaded.validateChoice({ provider: "claude", model: "claude-opus-4-6", effort: "xhigh" })
          .ok,
      ).toBe(false);
      expect(
        reloaded.validateChoice({
          provider: "claude",
          model: "claude-haiku-4-5-20251001",
          effort: "low",
        }).ok,
      ).toBe(false);
      expect(
        reloaded.validateChoice({
          provider: "claude",
          model: "claude-haiku-4-5-20251001",
          effort: null,
        }),
      ).toEqual({
        ok: true,
        choice: { provider: "claude", model: "claude-haiku-4-5-20251001", effort: null },
      });

      // A configured effort the default model cannot use does not stop a new chat.
      const fussy = new ChatModelRegistry(
        s.h.db,
        loadProviders({
          claude: {
            argv: ["claude"],
            prompt: "",
            supports_read_only: false,
            read_only_args: [],
            default_model: "claude-haiku-4-5-20251001",
            default_effort: "high",
          },
        }),
      );
      expect(fussy.resolveStartChoice("claude")).toEqual({
        ok: true,
        choice: { provider: "claude", model: "claude-haiku-4-5-20251001", effort: null },
      });
      // Asking for it by name is refused.
      expect(fussy.resolveStartChoice("claude", { effort: "high" }).ok).toBe(false);

      // Preference persistence works across registry reloads.
      reloaded.saveLastChoice({ provider: "claude", model: "opus", effort: "xhigh" });
      const third = new ChatModelRegistry(s.h.db, providers);
      expect(third.lastChoice()).toEqual({ provider: "claude", model: "opus", effort: "xhigh" });
    });
  });

  it("sends the opening prompt once only, as a note and not as the owner's words", async () => {
    await withPairChat(async ({ service, proc, id, sink, join, launcher }) => {
      expect(proc.config).toMatchObject({ provider: "claude", model: "sonnet", effort: "high" });
      expect(proc.sent("initialize")).toHaveLength(1);
      expect(proc.sent("user_message")).toEqual([PROMPT]);
      const events = () => service.events(id).map((e) => e.event);
      expect(events()).toContainEqual({ type: "note", text: `Started on ${KEY}` });
      expect(events().filter((e) => e.type === "user_message")).toEqual([]);

      // Not on a second viewer, a reconnect, the next turn or a model change.
      const second = await join(new FakeSink());
      second.leave();
      (await join(new FakeSink())).leave();
      endTurn(proc);
      proc.say({ type: "status", state: "idle" });
      expect(launcher.processes).toHaveLength(1);
      expect(proc.sent("user_message")).toEqual([PROMPT]);
      expect(sink.closed).toBeUndefined();
    });
  });

  it("applies a change made during a turn before the next one, and shows it as pending", async () => {
    await withPairChat(async ({ service, models, proc, id, sink, viewer, manager }) => {
      viewer.message({ type: "set_model", provider: "claude", model: "opus", effort: "max" });
      viewer.message({ type: "user_message", text: "Next question" });
      expect(proc.sent("set_model_choice")).toEqual([]);
      expect(sink.texts("model_state").at(-1)).toMatchObject({
        active: { model: "sonnet", effort: "high" },
        pending: { model: "opus", effort: "max" },
      });
      expect(manager().get(id)).toMatchObject({ model: "opus", effort: "max" });
      expect(models.lastChoice()).toEqual({ provider: "claude", model: "opus", effort: "max" });

      proc.say({ type: "assistant_text", text: "Briefing summary", model: "claude-sonnet-5-5" });
      endTurn(proc);
      // What answered is what ran the turn, not what was chosen during it.
      expect(service.events(id).map((e) => e.event)).toContainEqual({
        type: "assistant_text",
        text: "Briefing summary",
        provider: "claude",
        model: "claude-sonnet-5-5",
        effort: "high",
      });
      expect(proc.sent("set_model_choice")).toEqual([
        { type: "set_model_choice", provider: "claude", model: "opus", effort: "max" },
      ]);
      expect(proc.sent("user_message")).toEqual([PROMPT]);

      proc.say({ type: "model_applied", provider: "claude", model: "opus", effort: "max" });
      expect(proc.sent("user_message")).toEqual([
        PROMPT,
        { type: "user_message", text: "Next question" },
      ]);
    });
  });

  it("drops a waiting change when the owner goes back to what runs", async () => {
    await withPairChat(({ proc, sink, viewer }) => {
      viewer.message({ type: "set_model", provider: "claude", model: "opus", effort: "max" });
      viewer.message({ type: "set_model", provider: "claude", model: "sonnet", effort: "high" });
      expect(sink.texts("model_state").at(-1)).toMatchObject({ pending: null });
      endTurn(proc);
      expect(proc.sent("set_model_choice")).toEqual([]);
    });
  });

  it("goes back to the old model, and keeps the queue going, when the CLI refuses", async () => {
    await withPairChat(({ service, models, proc, id, viewer, manager, sink }) => {
      endTurn(proc);
      viewer.message({ type: "set_model", provider: "claude", model: "opus", effort: "max" });
      viewer.message({ type: "user_message", text: "Still there?" });
      proc.say({
        type: "model_rejected",
        provider: "claude",
        model: "sonnet",
        effort: "high",
        message: "Model 'opus' not found",
      });
      expect(service.events(id).map((e) => e.event)).toContainEqual({
        type: "error",
        message: "Could not switch to opus: Model 'opus' not found",
      });
      expect(manager().get(id)).toMatchObject({ model: "sonnet", effort: "high" });
      expect(models.lastChoice()).toMatchObject({ model: "sonnet" });
      expect(sink.texts("model_state").at(-1)).toMatchObject({
        active: { model: "sonnet" },
        pending: null,
      });
      expect(proc.sent("user_message").at(-1)).toEqual({
        type: "user_message",
        text: "Still there?",
      });
    });
  });

  it("gives up on a runner that never finishes a change, and sends what waited", async () => {
    await withPairChat(
      async ({ service, proc, id, viewer, manager }) => {
        endTurn(proc);
        viewer.message({ type: "set_model", provider: "claude", model: "opus", effort: "max" });
        viewer.message({ type: "user_message", text: "Waiting" });
        await until(() => proc.sent("user_message").length === 2);
        expect(manager().get(id)).toMatchObject({ model: "sonnet", effort: "high" });
        expect(service.events(id).map((e) => e.event)).toContainEqual({
          type: "error",
          message:
            "Could not switch to opus: the chat runner did not answer (deploy/provision.sh updates it)",
        });
      },
      { switchTimeoutMs: 30 },
    );
  });

  it("applies a choice made while the runner starts before the opening prompt", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const launcher = new FakeChatLauncher();
      launcher.autoIdle = false;
      const models = new ChatModelRegistry(s.h.db, loadProviders(PROVIDERS));
      const service = new ChatService({
        db: s.h.db,
        launcher,
        audit: createAudit({ db: s.h.db, logger: createLogger("error") }),
        models,
        sessions: {
          get: (id) => manager.get(id),
          attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
          detachViewer: (id, viewer) => {
            manager.detachViewer(id, viewer);
          },
        },
      });
      const manager: SessionManager = s.restart({ chat: service, chatModels: models });
      const starting = manager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
      await until(() => launcher.processes.length === 1);
      const proc = launcher.last;
      expect(proc.sent("user_message")).toEqual([]);
      proc.say({ type: "status", state: "idle" });
      const started = await starting;
      if (!started.ok) throw new Error(started.error);
      // A draft starts with no viewer, and the prompt goes out all the same.
      expect(proc.sent("user_message")).toEqual([PROMPT]);
      await manager.stop(started.session.id, OWNER);
    });
  });

  it("streams partial text without storing it or showing half a secret", async () => {
    await withPairChat(async ({ service, proc, id, sink, join }) => {
      const stored = service.events(id).length;
      proc.say({ type: "assistant_delta", text: "Reading the token sk-12345678" });
      await pause(160);
      // The last word may still grow into a secret, so it waits.
      expect(sink.texts("stream").at(-1)).toMatchObject({
        text: "Reading the token ",
        model: "sonnet",
      });
      proc.say({ type: "assistant_delta", text: "90abcdefghijklmnop done " });
      await pause(160);
      expect(sink.texts("stream_delta").at(-1)).toMatchObject({
        delta: "[redacted] done ",
        model: "sonnet",
      });
      expect(JSON.stringify(sink.frames)).not.toContain("sk-1234");
      expect(service.events(id)).toHaveLength(stored);

      // A viewer that joins in the middle gets what was written so far.
      const late = new FakeSink();
      (await join(late)).leave();
      expect(late.texts("replay")[0]).toMatchObject({
        streaming: { text: "Reading the token [redacted] done " },
      });
    });
  });

  it("notes a turn the owner stopped", async () => {
    await withPairChat(({ service, proc, id, viewer }) => {
      viewer.message({ type: "cancel" });
      expect(proc.sent("cancel")).toHaveLength(1);
      endTurn(proc);
      expect(
        service
          .events(id)
          .map((e) => e.event.type)
          .slice(-3),
      ).toEqual(["status", "note", "result"]);
    });
  });

  for (const live of [true, false]) {
    it(
      live
        ? "changes model and effort through the real runner without restarting the CLI"
        : "restarts the real runner with --resume when the CLI cannot change effort, keeping the conversation",
      async () => {
        const dir = makeTempDir();
        const fakeCli = join(dir, "claude");
        const stateFile = join(dir, "state.json");
        writeFileSync(fakeCli, fakeClaude(stateFile, live));
        chmodSync(fakeCli, 0o755);
        const providers = { claude: { ...PROVIDERS.claude, argv: [fakeCli] } };
        await withSessions(
          async (s) => {
            s.addItem(KEY, { mode: "draft" });
            const env = { ...process.env };
            delete env["HOLT_CHAT_BROKER"];
            delete env["HOLT_SESSION_ID"];
            const models = new ChatModelRegistry(s.h.db, loadProviders(providers));
            const service = new ChatService({
              db: s.h.db,
              launcher: createChatLauncher({
                spawn: () =>
                  spawn(process.execPath, [RUNNER], { stdio: ["pipe", "pipe", "pipe"], env }),
              }),
              audit: createAudit({ db: s.h.db, logger: createLogger("error") }),
              models,
              sessions: {
                get: (id) => manager.get(id),
                attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
                detachViewer: (id, viewer) => {
                  manager.detachViewer(id, viewer);
                },
              },
            });
            const manager: SessionManager = s.restart({ chat: service, chatModels: models });
            const results = (id: string) =>
              service.events(id).filter((e) => e.event.type === "result").length;

            // Nothing lists models yet, so the built-in aliases are what can be chosen.
            const started = await manager.start(
              { key: KEY, provider: "claude", kind: "chat", model: "haiku", effort: "low" },
              OWNER,
            );
            if (!started.ok) throw new Error(started.error);
            const id = started.session.id;
            await until(() => results(id) === 1);
            await until(() => models.providers()[0]?.source === "cli");

            const sink = new FakeSink();
            const opened = await service.open({
              sessionId: id,
              sink,
              deviceLabel: "phone",
              peer: "100.64.0.2",
            });
            if (!opened.ok) throw new Error(opened.reason);
            opened.viewer.message({
              type: "set_model",
              provider: "claude",
              model: "opus",
              effort: "max",
            });
            opened.viewer.message({ type: "user_message", text: "follow-up" });
            await until(() => results(id) === 2);

            const texts = service
              .events(id)
              .flatMap((e) => (e.event.type === "assistant_text" ? [e.event] : []));
            expect(texts.at(-1)).toMatchObject({
              text: `history=/contribute ${KEY}|follow-up model=opus effort=max`,
              effort: "max",
            });
            const state = JSON.parse(readFileSync(stateFile, "utf8")) as { spawns: string[][] };
            expect(state.spawns).toHaveLength(live ? 1 : 2);
            if (!live) {
              const again = state.spawns[1]!;
              expect(again[again.indexOf("--resume") + 1]).toBe("sess-keepconv1");
              // The restart keeps the permission flags of the mode.
              expect(again[again.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
            }
            opened.viewer.leave();
            await manager.stop(id, OWNER);
          },
          { providers },
        );
      },
    );
  }
});

/**
 * A CLI for the runner to drive. It keeps what it was told in `stateFile`, so a
 * resumed one remembers. With `live` it can change model and effort as it runs.
 */
function fakeClaude(stateFile: string, live: boolean): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const stateFile = ${JSON.stringify(stateFile)};
const argv = process.argv.slice(2);
const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { spawns: [], history: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
state.spawns.push(argv);
save();
let model = valueOf("--model");
let effort = valueOf("--effort");
const say = (line) => console.log(JSON.stringify(line));
const answer = (id, subtype, response) => say({ type: "control_response", response: { subtype, request_id: id, response } });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const { subtype } = msg.request;
    if (subtype === "initialize") {
      const levels = ["low", "medium", "high", "max"];
      return answer(msg.request_id, "success", {
        models: ["haiku", "opus"].map((value) => ({ value, displayName: value, supportsEffort: true, supportedEffortLevels: levels })),
      });
    }
    if (subtype === "set_model") {
      model = msg.request.model;
      return answer(msg.request_id, "success", {});
    }
    if (subtype === "apply_flag_settings" && ${String(live)}) {
      effort = msg.request.settings.effortLevel;
      return answer(msg.request_id, "success", {});
    }
    return answer(msg.request_id, "error", {});
  }
  if (msg.type !== "user") return;
  const resumed = valueOf("--resume");
  if (resumed === null && state.spawns.length > 1) state.history = [];
  state.history.push(msg.message.content);
  save();
  say({ type: "system", subtype: "init", session_id: "sess-keepconv1" });
  say({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "history=" + state.history.join("|") + " model=" + model + " effort=" + effort }] } });
  say({ type: "result", subtype: "success", session_id: "sess-keepconv1", duration_ms: 5, num_turns: 1 });
});
`;
}
