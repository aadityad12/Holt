/**
 * The demo's chat runner: it speaks the runner's line protocol (agent-runner/runner.mjs) to
 * Holt's real chat service, so a message goes through the real event path, the store and the
 * WebSocket. Nothing calls a model. Each answer is a script from demo/seed/chats.toml, and
 * every answer says it is one. Private document runs (Applier, Inbox) get the answers of
 * demo/seed/documents.toml.
 */
import { randomUUID } from "node:crypto";
import type { ChatLauncher, ChatProcess, RunnerConfig } from "../../server/src/chat/process.js";

/** One thing the agent does in a turn. */
export type ScriptStep =
  | { say: string }
  | { think: string }
  | { tool: string; input: string; output?: string; ok?: boolean; diff?: string }
  | { ask: string; input: string; command?: string; file_path?: string; diff?: string }
  /** The turn goes on for ever: the agent is busy when the demo is looked at. */
  | { busy: true }
  | { fail: string };

export interface ChatScript {
  /** The first message of the chat, as the seed sends it. */
  opening: string;
  steps: ScriptStep[];
}

/** What a private document run (Applier, Inbox) is asked, as Holt sends it. */
export interface DocumentRequest {
  instruction: string;
  files: readonly { name: string; text: string }[];
  output_schema?: Record<string, unknown>;
}

export interface ScriptBook {
  /** The final answer of a private document run, as the text the model would give. */
  document(request: DocumentRequest): string;
  /** The script for the first message of a chat, by that message. */
  opening(text: string): ScriptStep[] | undefined;
  /** The answer to anything else the visitor writes. */
  reply(text: string): ScriptStep[];
}

export interface PaceOptions {
  /** Between two steps of a turn, in milliseconds. */
  stepMs: number;
  /** Between two chunks of streamed text, in milliseconds. */
  chunkMs: number;
}

export const DEMO_PACE: PaceOptions = { stepMs: 900, chunkMs: 45 };

/** The first turn of a seeded chat happened before anyone looks: it plays at once. */
const OPENING_PACE: PaceOptions = { stepMs: 5, chunkMs: 0 };

type ExitInfo = { code: number | null; signal: string | null };

/** A runner with no process behind it. */
class ScriptedProcess implements ChatProcess {
  readonly ready = Promise.resolve();
  private readonly lineHandlers: ((line: string) => void)[] = [];
  private readonly exitHandlers: ((info: ExitInfo) => void)[] = [];
  private exitInfo: ExitInfo | undefined;
  private turn: AbortController | undefined;
  /** The answer a waiting request for permission gets, by the runner's own id. */
  private readonly asked = new Map<string, (allow: boolean) => void>();
  private turns = 0;
  private asks = 0;

  constructor(
    private readonly config: RunnerConfig,
    private readonly book: ScriptBook,
    private readonly pace: PaceOptions,
    private readonly documentDelayMs: () => number,
  ) {
    queueMicrotask(() => {
      this.say({ type: "permission_applied", level: config.permission ?? "read", queued: false });
      this.say({ type: "status", state: "idle" });
    });
  }

  writable(): boolean {
    return this.exitInfo === undefined;
  }

  write(message: object): boolean {
    if (!this.writable()) return false;
    const line = message as Record<string, unknown>;
    switch (line["type"]) {
      case "document_request":
        void this.answerDocument(line as unknown as DocumentRequest);
        break;
      case "user_message": {
        const text = typeof line["text"] === "string" ? line["text"] : "";
        const opening = this.turns === 0 ? this.book.opening(text) : undefined;
        this.turns += 1;
        void this.play(
          opening ?? this.book.reply(text),
          opening === undefined ? this.pace : OPENING_PACE,
        );
        break;
      }
      case "permission_response": {
        const id = String(line["id"]);
        this.asked.get(id)?.(line["allow"] === true);
        this.asked.delete(id);
        break;
      }
      case "set_permission":
        queueMicrotask(() => {
          this.say({ type: "permission_applied", level: line["level"], queued: false });
        });
        break;
      case "set_model_choice":
        queueMicrotask(() => {
          this.say({ type: "model_applied" });
        });
        break;
      case "cancel":
        this.turn?.abort();
        break;
      default:
        break;
    }
    return true;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandlers.push(handler);
  }

  onExit(handler: (info: ExitInfo) => void): void {
    this.exitHandlers.push(handler);
    if (this.exitInfo !== undefined) handler(this.exitInfo);
  }

  stop(): Promise<void> {
    this.turn?.abort();
    this.exit(0);
    return Promise.resolve();
  }

  stderrTail(): string {
    return "";
  }

  private say(line: object): void {
    if (this.exitInfo !== undefined) return;
    const text = JSON.stringify(line);
    for (const handler of this.lineHandlers) handler(text);
  }

  private exit(code: number): void {
    if (this.exitInfo !== undefined) return;
    this.exitInfo = { code, signal: null };
    for (const handler of this.exitHandlers) handler(this.exitInfo);
  }

  /** A document run answers once, says its files are gone, and ends, as the real one does. */
  private async answerDocument(request: DocumentRequest): Promise<void> {
    const delayMs = this.documentDelayMs();
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs).unref());
    }
    const text = this.book.document(request);
    const at = this.config.args.indexOf("--model");
    const model = (at < 0 ? undefined : this.config.args[at + 1]) ?? "claude-sonnet-5-5";
    this.say({
      type: "document_usage",
      session_id: randomUUID(),
      modelUsage: {
        [model]: {
          inputTokens: 2_000 + text.length,
          outputTokens: Math.ceil(text.length / 3),
          cacheReadInputTokens: 18_000,
          cacheCreationInputTokens: 4_000,
        },
      },
    });
    this.say({ type: "document_result", text });
    this.say({ type: "document_cleaned" });
    this.exit(0);
  }

  private async play(steps: readonly ScriptStep[], pace: PaceOptions): Promise<void> {
    const turn = new AbortController();
    this.turn = turn;
    const started = Date.now();
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
        turn.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    this.say({ type: "status", state: "working" });
    let tools = 0;
    for (const step of steps) {
      if (turn.signal.aborted) break;
      await pause(pace.stepMs);
      if (turn.signal.aborted) break;
      if ("say" in step) {
        for (const chunk of step.say.match(/\S+\s*/g) ?? []) {
          this.say({ type: "assistant_delta", text: chunk });
          await pause(pace.chunkMs);
          if (turn.signal.aborted) break;
        }
        this.say({ type: "assistant_text", text: step.say });
      } else if ("think" in step) {
        this.say({ type: "assistant_thinking_summary", summary: step.think });
      } else if ("tool" in step) {
        tools += 1;
        const id = `toolu_demo_${this.turns}_${tools}`;
        this.say({
          type: "tool_use",
          id,
          name: step.tool,
          input_summary: step.input,
          ...(step.diff === undefined ? {} : { diff: step.diff }),
        });
        await pause(pace.stepMs);
        this.say({
          type: "tool_result",
          id,
          ok: step.ok ?? true,
          output_summary: step.output ?? "",
        });
      } else if ("ask" in step) {
        this.asks += 1;
        // Never the same twice, also when the chat is continued with a new runner.
        const id = `perm_demo_${randomUUID()}`;
        const answer = new Promise<boolean>((resolve) => {
          this.asked.set(id, resolve);
          turn.signal.addEventListener("abort", () => resolve(false));
        });
        this.say({ type: "status", state: "waiting" });
        this.say({
          type: "permission_request",
          id,
          tool: step.ask,
          input_summary: step.input,
          ...(step.command === undefined ? {} : { command: step.command }),
          ...(step.file_path === undefined ? {} : { file_path: step.file_path }),
          ...(step.diff === undefined ? {} : { diff: step.diff }),
          full_runs: true,
        });
        const allowed = await answer;
        if (turn.signal.aborted) break;
        // The owner is watching now: the rest of the turn comes at the pace of an answer.
        pace = this.pace;
        this.say({ type: "status", state: "working" });
        const toolId = `toolu_demo_${this.turns}_ask${this.asks}`;
        this.say({ type: "tool_use", id: toolId, name: step.ask, input_summary: step.input });
        await pause(pace.stepMs);
        this.say({
          type: "tool_result",
          id: toolId,
          ok: allowed,
          output_summary: allowed
            ? "Demo: nothing was run. This is a scripted answer."
            : "The owner said no.",
        });
      } else if ("busy" in step) {
        await new Promise<void>((resolve) =>
          turn.signal.addEventListener("abort", () => resolve()),
        );
      } else {
        this.say({ type: "error", message: step.fail });
      }
    }
    if (this.turn === turn) this.turn = undefined;
    const duration = pace === OPENING_PACE ? 14_000 + tools * 7_000 : Date.now() - started;
    this.say({
      type: "result",
      duration,
      turns: 1,
      ...(this.config.provider === "claude" ? { cost: 0 } : {}),
    });
    this.say({ type: "status", state: "idle" });
  }
}

/** Starts a scripted runner for every chat and every private document run. */
export class ScriptedChatLauncher implements ChatLauncher {
  private documentDelayMs = 300;

  constructor(
    private readonly book: ScriptBook,
    private readonly pace: PaceOptions = DEMO_PACE,
  ) {}

  setDocumentDelayMs(ms: number): void {
    this.documentDelayMs = ms;
  }

  launch(request: Parameters<ChatLauncher["launch"]>[0]): ChatProcess {
    return new ScriptedProcess(request.config, this.book, this.pace, () => this.documentDelayMs);
  }
}
