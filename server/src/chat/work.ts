/**
 * What the chats left running after their turn: a build the agent detached, say. The chat
 * broker (agent-chat-broker) finds it on the agent's side by the chat id each process inherits,
 * and `agentctl chat-work` relays one JSON line each time that changes, for every chat at once.
 * One relay serves all chats, so this works for a chat whose runner has gone too, and costs
 * nothing while nothing runs: the broker only looks while a runner or such work exists.
 *
 * What is found is kept in `chat_work`, so a restart of Holt still shows it and can say that it
 * ended. The agent chooses the command and its output, and can unset or forge the chat id they
 * are filed under: everything here is cleaned of secrets, cut short and shown as text only.
 * Whether a command worked is never known (it is no child of anyone Holt can ask), so it only
 * ever "ended".
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { CHAT_WORK_ID_RE, isSessionId, type ChatWorkDto } from "@holt/shared";
import type { Db } from "../db.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";
import { LineSplitter } from "./process.js";
import { scrub } from "./sanitize.js";

const exec = promisify(execFile);

export const WORK_COMMAND_MAX = 200;
export const WORK_LINE_MAX = 300;
const MAX_PER_CHAT = 5;
const MAX_CHATS = 64;
const MAX_SNAPSHOT_BYTES = 512 * 1024;
const RETRY_FIRST_MS = 2000;
const RETRY_MAX_MS = 60_000;
const STOP_TIMEOUT_MS = 30_000;
/** A command of the turn that runs is in the chat already: it is shown once the turn is over. */
const TURN_SLACK_MS = 2000;

/** Control and bidirectional-override characters: they could make the text say something else. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** Untrusted text as one short plain line. */
export function cleanText(text: string, max: number): string {
  const plain = scrub(text.slice(0, max * 8))
    .replace(UNSAFE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** `[182/289]` or `45%` in a line, and nothing that only looks a bit like them. */
export function progressOf(line: string | null): ChatWorkDto["progress"] {
  if (line === null) return null;
  const count = /\[(\d{1,9})\/(\d{1,9})\]/.exec(line);
  if (count !== null) {
    const done = Number(count[1]);
    const total = Number(count[2]);
    return total > 0 && done <= total ? { done, total } : null;
  }
  const percent = /(?:^|[\s([])(\d{1,3})(?:\.\d+)?%(?=$|[\s)\]])/.exec(line);
  if (percent !== null && Number(percent[1]) <= 100)
    return { done: Number(percent[1]), total: 100 };
  return null;
}

/** Work that runs, without what the turn running now started: that turn shows it already. */
export function visibleWork(
  work: readonly ChatWorkDto[],
  turnStartedAt: number | undefined,
): ChatWorkDto[] {
  if (turnStartedAt === undefined) return [...work];
  return work.filter((item) => Date.parse(item.started_at) < turnStartedAt - TURN_SLACK_MS);
}

interface RawItem {
  id: string;
  started: number;
  command: string;
  line: string | null;
}

/** The broker's line, or undefined when it is not exactly what the broker sends. */
export function parseSnapshot(line: string): Map<string, RawItem[]> | undefined {
  if (line.length > MAX_SNAPSHOT_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { type, chats } = parsed as { type?: unknown; chats?: unknown };
  if (type !== "work" || typeof chats !== "object" || chats === null || Array.isArray(chats))
    return undefined;
  const found = new Map<string, RawItem[]>();
  for (const [chat, items] of Object.entries(chats as Record<string, unknown>).slice(
    0,
    MAX_CHATS,
  )) {
    if (!isSessionId(chat) || !Array.isArray(items)) return undefined;
    const list: RawItem[] = [];
    for (const item of items.slice(0, MAX_PER_CHAT) as unknown[]) {
      const { id, started, command, line: text } = (item ?? {}) as Record<string, unknown>;
      if (
        typeof id !== "string" ||
        !CHAT_WORK_ID_RE.test(id) ||
        typeof started !== "number" ||
        !Number.isSafeInteger(started) ||
        started < 0 ||
        typeof command !== "string" ||
        (text !== null && typeof text !== "string")
      )
        return undefined;
      list.push({ id, started, command, line: text });
    }
    found.set(chat, list);
  }
  return found;
}

export type WorkSpawn = (file: string, args: readonly string[]) => ChildProcess;
export type WorkStopFn = (sessionId: string, workId: string) => Promise<"stopped" | "gone">;

const spawnWatcher: WorkSpawn = (file, args) =>
  spawn(file, [...args], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" } });

export const agentctlStopWork: WorkStopFn = async (sessionId, workId) => {
  if (!isSessionId(sessionId) || !CHAT_WORK_ID_RE.test(workId)) throw new Error("bad work id");
  const { stdout } = await exec(
    SUDO_PATH,
    ["-n", "-u", "agent", AGENTCTL_PATH, "chat-work-stop", sessionId, workId],
    { timeout: STOP_TIMEOUT_MS, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin" } },
  );
  const result = stdout.trim();
  if (result !== "stopped" && result !== "gone") throw new Error("the work could not be stopped");
  return result;
};

/** How a piece of work ended, as far as Holt can know it. */
export interface EndedWork {
  sessionId: string;
  command: string;
  started_at: string;
  /** Holt watched it end; otherwise it ended while Holt could not see the chat service. */
  watched: boolean;
  /** The owner pressed its Stop. */
  stopped: boolean;
}

export interface ChatWorkOptions {
  db: Db;
  /** A chat session Holt knows: work filed under anything else is not shown. */
  isChat: (sessionId: string) => boolean;
  /** When the turn running in a chat began, or undefined between turns. */
  turnStartedAt?: (sessionId: string) => number | undefined;
  onEnded: (ended: EndedWork) => void;
  spawn?: WorkSpawn;
  stop?: WorkStopFn;
  retryMs?: number;
  logger?: { warn: (fields: object, message: string) => void };
}

export type StopWorkOutcome =
  { ok: true; result: "stopped" | "gone" } | { ok: false; status: 404 | 502; error: string };

interface Row {
  session_id: string;
  work_id: string;
  command: string;
  started_at: string;
}

export class ChatWork {
  /** By chat, then by id. Until the broker answers, what was kept, marked unchecked. */
  private readonly items = new Map<string, Map<string, ChatWorkDto>>();
  /** Entries seen outside their starting turn: only those get an ended note and alert. */
  private readonly shown = new Set<string>();
  private readonly stopping = new Set<string>();
  private child: ChildProcess | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retry: number;
  /** The next snapshot is the first since the relay (re)started. */
  private first = true;
  private closed = false;
  private read = false;

  constructor(private readonly options: ChatWorkOptions) {
    this.retry = options.retryMs ?? RETRY_FIRST_MS;
  }

  /** What was kept, read once: the database is migrated only after this is built. */
  private loaded(): Map<string, Map<string, ChatWorkDto>> {
    if (this.read) return this.items;
    this.read = true;
    const rows = this.options.db
      .prepare("SELECT session_id, work_id, command, started_at FROM chat_work ORDER BY started_at")
      .all() as Row[];
    for (const row of rows) {
      this.chat(row.session_id).set(row.work_id, {
        id: row.work_id,
        command: row.command,
        started_at: row.started_at,
        line: null,
        progress: null,
        checked: false,
      });
      this.shown.add(`${row.session_id} ${row.work_id}`);
    }
    return this.items;
  }

  /** What runs in a chat, oldest first. */
  list(sessionId: string): ChatWorkDto[] {
    return [...(this.loaded().get(sessionId)?.values() ?? [])];
  }

  /** What the owner sees in a chat: hides work started during the turn that still runs. */
  visible(sessionId: string): ChatWorkDto[] {
    const items = visibleWork(this.list(sessionId), this.options.turnStartedAt?.(sessionId));
    for (const item of items) this.shown.add(`${sessionId} ${item.id}`);
    return items;
  }

  has(sessionId: string): boolean {
    return (this.loaded().get(sessionId)?.size ?? 0) > 0;
  }

  /** Whether the lists are what the broker says now, not what was kept from before. */
  current(): boolean {
    return this.child !== undefined && !this.first;
  }

  /** Starts the relay, and starts it again whenever it ends, until `close`. */
  start(): void {
    if (this.closed || this.child !== undefined) return;
    this.loaded();
    const child = (this.options.spawn ?? spawnWatcher)(SUDO_PATH, [
      "-n",
      "-u",
      "agent",
      AGENTCTL_PATH,
      "chat-work",
    ]);
    this.child = child;
    this.first = true;
    const splitter = new LineSplitter((line) => {
      try {
        this.apply(line);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        this.options.logger?.warn(
          typeof code === "string" ? { code: code.slice(0, 40) } : {},
          "what the chats left running could not be recorded",
        );
      }
    }, MAX_SNAPSHOT_BYTES);
    child.stdout?.on("data", (chunk: Buffer) => {
      splitter.push(chunk);
    });
    child.stdin?.on("error", () => undefined);
    child.on("error", () => undefined);
    child.once("close", () => {
      if (this.child !== child) return;
      this.child = undefined;
      // Nobody can say now whether it still runs.
      for (const items of this.items.values())
        for (const [id, item] of items) items.set(id, { ...item, checked: false });
      if (this.closed) return;
      this.timer = setTimeout(() => this.start(), this.retry);
      this.timer.unref();
      this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    child?.stdin?.end();
    try {
      child?.kill("SIGTERM");
    } catch {
      /* A child of another user may refuse a signal; its input is closed. */
    }
  }

  /** Ends one entry, through the broker, which checks again that it is that chat's. */
  async stop(sessionId: string, workId: string): Promise<StopWorkOutcome> {
    if (this.loaded().get(sessionId)?.has(workId) !== true)
      return { ok: false, status: 404, error: "that is not running in this chat" };
    const key = `${sessionId} ${workId}`;
    this.stopping.add(key);
    try {
      const result = await (this.options.stop ?? agentctlStopWork)(sessionId, workId);
      // It had ended by itself: the note must not say the owner stopped it.
      if (result === "gone") this.stopping.delete(key);
      return { ok: true, result };
    } catch {
      this.stopping.delete(key);
      return { ok: false, status: 502, error: "the work could not be stopped" };
    }
  }

  private chat(sessionId: string): Map<string, ChatWorkDto> {
    let items = this.items.get(sessionId);
    if (items === undefined) {
      items = new Map();
      this.items.set(sessionId, items);
    }
    return items;
  }

  private apply(line: string): void {
    const snapshot = parseSnapshot(line);
    if (snapshot === undefined) {
      this.options.logger?.warn({}, "the chat service sent a list of work Holt does not read");
      return;
    }
    const watched = !this.first;
    this.first = false;
    this.retry = this.options.retryMs ?? RETRY_FIRST_MS;
    const { db } = this.options;
    const keep = db.prepare(
      "INSERT OR IGNORE INTO chat_work (session_id, work_id, command, started_at) VALUES (?, ?, ?, ?)",
    );
    const next = new Map<string, Map<string, ChatWorkDto>>();
    for (const [sessionId, raw] of snapshot) {
      if (!this.options.isChat(sessionId)) continue;
      const turnStartedAt = this.options.turnStartedAt?.(sessionId);
      const items = new Map<string, ChatWorkDto>();
      for (const item of raw) {
        const before = this.items.get(sessionId)?.get(item.id);
        const text = item.line === null ? "" : cleanText(item.line, WORK_LINE_MAX);
        const shown = text === "" ? null : text;
        const dto: ChatWorkDto = {
          id: item.id,
          // The first command and start seen stay: a restart shows what was shown.
          command: before?.command ?? (cleanText(item.command, WORK_COMMAND_MAX) || "a command"),
          started_at: before?.started_at ?? new Date(item.started * 1000).toISOString(),
          line: shown,
          progress: progressOf(shown),
          checked: true,
        };
        if (
          turnStartedAt === undefined ||
          Date.parse(dto.started_at) < turnStartedAt - TURN_SLACK_MS
        ) {
          this.shown.add(`${sessionId} ${dto.id}`);
        }
        keep.run(sessionId, dto.id, dto.command, dto.started_at);
        items.set(dto.id, dto);
      }
      if (items.size > 0) next.set(sessionId, items);
    }
    const ended: EndedWork[] = [];
    const forget = db.prepare("DELETE FROM chat_work WHERE session_id = ? AND work_id = ?");
    for (const [sessionId, items] of this.items) {
      for (const [id, item] of items) {
        if (next.get(sessionId)?.has(id) === true) continue;
        forget.run(sessionId, id);
        const key = `${sessionId} ${id}`;
        const stopped = this.stopping.delete(key);
        const wasShown = this.shown.delete(key);
        // A command that started and finished within one running turn was never left running.
        if (watched && !stopped && !wasShown) continue;
        ended.push({
          sessionId,
          command: item.command,
          started_at: item.started_at,
          watched,
          stopped,
        });
      }
    }
    this.items.clear();
    for (const [sessionId, items] of next) this.items.set(sessionId, items);
    for (const end of ended) this.options.onEnded(end);
  }
}

/** "2 h 5 min", "42 min", "30 s". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** The line the chat gets when work ends: never "succeeded", which nobody knows. */
export function endedNote(ended: EndedWork, now: number): string {
  const what = `"${ended.command.length > 80 ? `${ended.command.slice(0, 79)}…` : ended.command}"`;
  if (!ended.watched)
    return `${what} is no longer running. It ended while Holt could not watch it.`;
  const after = formatDuration(now - Date.parse(ended.started_at));
  return ended.stopped ? `${what} was stopped after ${after}` : `${what} ended after ${after}`;
}
