/**
 * The chat of an agent session: the conversation, and a composer fixed under it
 * with the model and effort controls.
 *
 * Everything the agent wrote is shown as text. Its messages go through
 * SafeMarkdown; what the owner wrote, tool input, tool output and diffs are
 * plain text.
 */
import {
  CHAT_MAX_STORED_EVENTS,
  CHAT_MAX_USER_MESSAGE_BYTES,
  CHAT_PERMISSION_NAMES,
  chatPath,
  fullAccessProblem,
  limitPermission,
  TERMINAL_CLOSE_SIGNED_OUT,
  type ApprovalDto,
  type ChatEvent,
  type ChatModelChoice,
  type ChatModelState,
  type ChatPermission,
  type ChatPermissionState,
  type ChatProviderModelsDto,
  type ChatServerMessage,
  type PauseReason,
  type SessionDto,
} from "@holt/shared";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  ApiResponseError,
  postChatMessage,
  postContinueSession,
  putChatPermission,
  UnauthorizedError,
} from "../api.js";
import {
  appendChatEvent,
  buildChatLog,
  EMPTY_CHAT_LOG,
  toItems,
  type Block,
  type Item,
  type Tool,
} from "../chat/blocks.js";
import { ChatConnection, socketUrl } from "../chat/connection.js";
import { useFitInput } from "../chat/fit-input.js";
import { isSendKey } from "../chat/send-key.js";
import { toFile, type TextFile } from "../pulls/handoff.js";
import type { ConnectionStatus, SocketLike, TimerApi } from "../terminal/connection.js";
import { ApprovalCard } from "./ApprovalCard.js";
import {
  AttachButton,
  AttachmentList,
  MessageAttachments,
  useAttachments,
} from "./AttachmentComposer.js";
import { DiffView } from "./DiffView.js";
import { Blockers, blockersOf } from "./Blockers.js";
import { GivenNote, isGivenNote } from "./GivenNote.js";
import { HelperRow, isHelperNote } from "./HelperRow.js";
import { isPeerNote, PeerMessage } from "./PeerMessage.js";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  ChevronRightIcon,
  CrossIcon,
  SendIcon,
  StopIcon,
} from "./icons.js";
import { NotesProject, OwnMessageActions } from "../context/SaveToNotes.js";
import { formatEffortLabel, formatModelLabel, ModelPicker } from "./ModelPicker.js";
import { PermissionPicker } from "./PermissionPicker.js";
import { parseWorkEndedNote, RunningWorkStrip } from "./RunningWork.js";
import { SafeMarkdown } from "./SafeMarkdown.js";

export interface ChatLiveState {
  agent: string;
  connection: ConnectionStatus | "connecting";
}

/** Something for the owner to send, from beside the chat or from another page. */
export interface InsertedDraft {
  id: number;
  text: string;
  file?: TextFile | undefined;
  /** What the chat has to be allowed for it. */
  level?: "read" | "full" | undefined;
}

export interface ChatViewProps {
  /** `holt-` and eight hex digits; the socket is `/ws/chat/<id>`. */
  sessionId: string;
  /** Another socket path of this origin, for a chat that is not a session. */
  wsPath?: string;
  /** Told when the connection comes up, drops, or ends for good. */
  onStatus?: (status: ConnectionStatus) => void;
  /** Told whenever the agent's state or the connection changes, for the page header. */
  onLiveState?: (state: ChatLiveState) => void;
  /** A newly received result ends a turn. */
  onTurnFinished?: () => void;
  /** The owner's message or Continue made a paused or ended chat go on. */
  onContinued?: () => void;
  /** The model controls to show before the history arrives. */
  initialModelState?: ChatModelState | null;
  /** What the chat is about and its rules, which say what permission it may have. */
  session?:
    | (Pick<SessionDto, "key" | "mode" | "permission" | "can_continue" | "work" | "paused"> &
        Partial<Pick<SessionDto, "end_reason" | "project">>)
    | null;
  /** Called when the owner stops a running command from the strip above the composer. */
  onWorkStopped?: (session: SessionDto) => void;
  /** A line shown above the conversation, such as what the session's mode means. */
  notice?: string | undefined;
  /** Appends a quoted snippet (e.g. from Changes) into the chat draft and focuses the composer. */
  insertDraft?: InsertedDraft | null;
  /** The sign-in ended. */
  onUnauthorized?: () => void;
  /** Tests bring their own socket and timers. */
  socketFactory?: (url: string) => SocketLike;
  timers?: TimerApi;
}

type Shown = ConnectionStatus | "connecting";

/** The last whole message that was put in for the owner. Unchanged, the next one replaces it. */
let lastTask = "";

/** This close to the bottom, the conversation keeps following new messages. */
const FOLLOW_PX = 80;

/** Not every browser has it. */
const fontsOf = () => document.fonts as FontFaceSet | undefined;
const INPUT_MAX_PX = 160;

const UTF8_ENCODER = new TextEncoder();
const textBytes = (text: string): number => UTF8_ENCODER.encode(text).length;

function draftStorageKey(sessionId: string): string {
  return `holt:chat-draft:${sessionId}`;
}

function readChatDraft(sessionId: string): string {
  try {
    return sessionStorage.getItem(draftStorageKey(sessionId)) ?? "";
  } catch {
    return "";
  }
}

function writeChatDraft(sessionId: string, value: string): void {
  try {
    if (value === "") sessionStorage.removeItem(draftStorageKey(sessionId));
    else sessionStorage.setItem(draftStorageKey(sessionId), value);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/** What was put in with a level or a file: both hold for the message that is sent with it. */
type Task = Pick<InsertedDraft, "file" | "level">;
const taskStorageKey = (sessionId: string): string => `holt:chat-task:${sessionId}`;

/** Kept as long as the draft: without it, a message that only asks to read goes out at any level. */
function readTask(sessionId: string): Task | null {
  try {
    return JSON.parse(sessionStorage.getItem(taskStorageKey(sessionId)) ?? "null") as Task | null;
  } catch {
    return null;
  }
}

function keepTask(sessionId: string, task: Task | null): void {
  try {
    if (task === null) sessionStorage.removeItem(taskStorageKey(sessionId));
    else sessionStorage.setItem(taskStorageKey(sessionId), JSON.stringify(task));
  } catch {
    // As with the draft.
  }
}

/** Put in the composer by a tap, to be read or changed before it is sent. */
const STARTERS = [
  "Read the issue and tell me your plan before you change anything.",
  "Reproduce the problem and show me what happens.",
  "Explain the code this issue is about.",
];

export { isSendKey, toItems };

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

/** The end of a long path says more than its start. */
function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return path.startsWith("/") && parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

function parseInput(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    // Cut to size, or not JSON.
    return undefined;
  }
}

/** The file, command or search a tool call is about, when its input says. */
function toolSummary(raw: string): string {
  const input = parseInput(raw);
  if (input !== undefined) {
    if (Array.isArray(input["tasks"])) {
      const tasks = input["tasks"] as ({ title?: unknown; task?: unknown } | null)[];
      return oneLine(tasks.map((task) => String(task?.title ?? task?.task ?? "")).join(", "));
    }
    for (const key of ["file_path", "path"]) {
      const value = input[key];
      if (typeof value === "string" && value !== "") return oneLine(shortPath(value));
    }
    for (const key of ["command", "pattern", "query", "url", "skill", "description", "text"]) {
      const value = input[key];
      if (typeof value === "string" && value !== "") return oneLine(value);
    }
  }
  return oneLine(raw);
}

const HOLT_TOOLS: ReadonlyMap<string, string> = new Map([
  ["delegate", "Helpers"],
  ["project_chats", "Other chats"],
]);

/** `mcp__server__tool` reads as `server · tool`, and Holt's own tool as what it does. */
const toolName = (name: string): string =>
  HOLT_TOOLS.get(name.replace(/^mcp__holt__/, "")) ??
  (name.startsWith("mcp__") ? name.slice(5).split("__").join(" · ") : name);

const ToolRow = memo(function ToolRow({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false);
  const { use, result } = tool;
  const status = result === undefined ? "running" : result.ok ? "ok" : "failed";
  const label = { running: "Running", ok: "Done", failed: "Failed" }[status];
  const input = use === undefined ? undefined : parseInput(use.input_summary);
  const command = typeof input?.["command"] === "string" ? input["command"] : undefined;
  return (
    <div className="chat-tool" data-status={status}>
      <button
        type="button"
        className="chat-tool-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="chat-tool-state" title={label}>
          {status === "ok" ? <CheckIcon /> : status === "failed" ? <CrossIcon /> : null}
          <span className="visually-hidden">{label}</span>
        </span>
        <span className="chat-tool-name">{toolName(use?.name ?? "Tool")}</span>
        <span className="chat-tool-summary">
          {toolSummary(use?.input_summary ?? result?.output_summary ?? "")}
        </span>
        <span className="chat-tool-chevron">
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </span>
      </button>
      {open ? (
        <div className="chat-tool-body">
          {use === undefined ? null : use.diff !== undefined ? (
            <DiffView diff={use.diff} />
          ) : (
            <>
              <p className="chat-tool-label">{command === undefined ? "Input" : "Command"}</p>
              <pre className="chat-pre">
                <code>
                  {command ??
                    (input === undefined ? use.input_summary : JSON.stringify(input, null, 2))}
                </code>
              </pre>
            </>
          )}
          {result === undefined ? null : (
            <>
              <p className="chat-tool-label">Output</p>
              <pre className="chat-pre">
                <code>{result.output_summary}</code>
              </pre>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
});

const seqOf = (item: Item): number => (item.kind === "tool" ? item.seq : item.stored.seq);

/** The files a finished edit changed, as its diff names them. */
function changedFiles({ use, result }: Tool): string[] {
  if (use?.diff === undefined || result?.ok !== true) return [];
  const named = [...use.diff.matchAll(/^--- (.+)\n\+\+\+ (.+)$/gm)].map(([, before, after]) =>
    after === "/dev/null" ? before! : after!,
  );
  return named.length === 0 ? [use.id] : named;
}

function runLabel(finished: readonly Tool[]): string {
  const failed = finished.filter(({ result }) => result?.ok === false).length;
  const files = new Set(finished.flatMap(changedFiles)).size;
  return [
    `${finished.length} ${finished.length === 1 ? "step" : "steps"}`,
    failed === 0 ? "" : `${failed} failed`,
    files === 0 ? "" : `${files} ${files === 1 ? "file" : "files"} changed`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * What the agent did between two messages. Finished steps fold into one line that opens; a step
 * that failed or still runs is always shown. A single finished step is a line by itself already.
 */
const Run = memo(function Run({ parts }: { parts: readonly Item[] }) {
  const [open, setOpen] = useState(false);
  const tools = parts.filter((part) => part.kind === "tool");
  const finished = tools.filter(({ result }) => result !== undefined);
  const folds = finished.filter(({ result }) => result?.ok === true).length > 1;
  const shown =
    open || !folds
      ? parts
      : tools.filter(({ result }) => result === undefined || result.ok === false);
  return (
    <div className="chat-tools">
      {folds ? (
        <button
          type="button"
          className="chat-steps-head"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
          {runLabel(finished)}
        </button>
      ) : null}
      {shown.map((part) =>
        part.kind === "tool" ? (
          <ToolRow key={part.seq} tool={part} />
        ) : part.stored.event.type === "assistant_thinking_summary" ? (
          <Thinking key={part.stored.seq} text={part.stored.event.summary} />
        ) : null,
      )}
    </div>
  );
});

interface Approvals {
  /** The requests of the session by Holt's id for them. */
  byId: ReadonlyMap<string, ApprovalDto>;
  level: ChatPermission | undefined;
  onUpdate: (approval: ApprovalDto) => void;
  onUnauthorized: (() => void) | undefined;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** Markdown is costly to parse: a message that has not changed is not parsed again. */
const Message = memo(function Message({ text }: { text: string }) {
  return <SafeMarkdown showHtml>{text}</SafeMarkdown>;
});

const Thinking = memo(function Thinking({ text }: { text: string }) {
  return (
    <details className="chat-thinking">
      <summary>Thinking</summary>
      <Message text={text} />
    </details>
  );
});

const CopyMessageButton = memo(function CopyMessageButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="chat-copy-btn"
      aria-label={copied ? "Copied message" : "Copy message"}
      title={copied ? "Copied" : "Copy"}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          },
          () => undefined,
        );
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
});

const EventRow = memo(function EventRow({
  event,
  approvals,
  providers,
}: {
  event: ChatEvent;
  approvals: Approvals;
  providers: readonly ChatProviderModelsDto[];
}) {
  switch (event.type) {
    case "note": {
      if (isPeerNote(event)) return <PeerMessage note={event} />;
      if (isGivenNote(event)) return <GivenNote note={event} />;
      const workEnded = parseWorkEndedNote(event.text);
      return (
        <div className="chat-note" role="note">
          <span>
            {workEnded === null ? (
              event.text
            ) : (
              <>
                <code className="work-ended-cmd">{workEnded.command}</code> {workEnded.rest}
              </>
            )}
          </span>
        </div>
      );
    }
    case "user_message":
      return (
        <div className="chat-row-user">
          <div className="chat-bubble-user">
            <MessageAttachments attachments={event.attachments} />
            {event.text !== "" ? <div className="chat-bubble-text">{event.text}</div> : null}
          </div>
          {event.text === "" ? null : (
            <OwnMessageActions text={event.text}>
              <CopyMessageButton text={event.text} />
            </OwnMessageActions>
          )}
        </div>
      );
    case "assistant_text":
      return (
        <div className="chat-assistant">
          <Message text={event.text} />
          <div className="chat-assistant-actions">
            <CopyMessageButton text={event.text} />
          </div>
        </div>
      );
    case "permission_request": {
      const approval =
        event.approval_id === undefined ? undefined : approvals.byId.get(event.approval_id);
      if (approval !== undefined) {
        return (
          <ApprovalCard
            approval={approval}
            level={approvals.level}
            onUpdate={approvals.onUpdate}
            {...(approvals.onUnauthorized === undefined
              ? {}
              : { onUnauthorized: approvals.onUnauthorized })}
          />
        );
      }
      // Holt has no record of it, so there is nothing to answer here.
      return (
        <div className="chat-permission" role="status">
          <p>
            <strong>Waiting for approval</strong> — {event.tool}
          </p>
          <pre className="chat-pre">
            <code>{event.input_summary}</code>
          </pre>
        </div>
      );
    }
    case "result": {
      // The foot of a turn: which model answered, and how long it took.
      const model = formatModelLabel(event.model, providers, event.provider);
      return (
        <p className="chat-result">
          {model === undefined ? null : (
            <span data-testid="assistant-model">
              {model}
              {event.effort === undefined ? "" : ` · ${formatEffortLabel(event.effort)}`}
            </span>
          )}
          <span>{formatDuration(event.duration)}</span>
        </p>
      );
    }
    case "error":
      return (
        <p className="chat-error" role="alert">
          {event.message}
        </p>
      );
    default:
      return null;
  }
});

const PROBLEMS: Readonly<Record<string, string>> = {
  queue_full: "Too many messages are waiting. Wait for the agent.",
  message_too_big: "That message is too long.",
  session_ended: "The session has ended.",
  bad_message: "That could not be sent.",
  invalid_model: "That model or effort level is not available.",
  provider_unavailable: "That provider cannot be used in this chat.",
  model_change_unavailable: "Model switching is not available on this server.",
  "too many viewers": "Too many tabs are open on this chat. Close another tab to reconnect.",
};

/** Splits streaming markdown into completed top-level blocks + a live trailing block. */
function splitStreamingBlocks(text: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  let idx = 0;
  while (idx < text.length) {
    const nl = text.indexOf("\n", idx);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(idx, lineEnd);
    const trimmed = line.trimStart();
    if (fence === null) {
      if (trimmed.startsWith("```")) fence = "```";
      else if (trimmed.startsWith("~~~")) fence = "~~~";
      else if (trimmed === "" && nl !== -1 && idx > start) {
        const piece = text.slice(start, idx).trimEnd();
        if (piece !== "") blocks.push(piece);
        start = lineEnd + 1;
      }
    } else if (trimmed.startsWith(fence)) {
      fence = null;
    }
    if (nl === -1) break;
    idx = nl + 1;
  }
  const tail = text.slice(start);
  if (tail !== "" || blocks.length === 0) blocks.push(tail);
  return blocks;
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({ text }: { text: string }) {
  return <SafeMarkdown>{text}</SafeMarkdown>;
});

const StreamingMessage = memo(function StreamingMessage({ text }: { text: string }) {
  const parts = useMemo(() => splitStreamingBlocks(text), [text]);
  return (
    <div className="chat-assistant" data-testid="chat-streaming" aria-live="off">
      <div className="chat-md">
        {parts.map((part, index) => (
          <MemoMarkdownBlock key={index} text={part} />
        ))}
      </div>
    </div>
  );
});

const ChatHistoryList = memo(function ChatHistoryList({
  blocks,
  approvals,
  providers,
}: {
  blocks: readonly Block[];
  approvals: Approvals;
  providers: readonly ChatProviderModelsDto[];
}) {
  return (
    <>
      {blocks.map((block) =>
        block.kind === "run" ? (
          <Run key={seqOf(block.parts[0]!)} parts={block.parts} />
        ) : isHelperNote(block.stored) ? (
          <HelperRow
            key={block.stored.seq}
            start={block.stored}
            end={block.end !== undefined && isHelperNote(block.end) ? block.end : undefined}
            onUnauthorized={approvals.onUnauthorized}
          />
        ) : (
          <EventRow
            key={block.stored.seq}
            event={block.stored.event}
            approvals={approvals}
            providers={providers}
          />
        ),
      )}
    </>
  );
});

const PAUSE_TEXTS: Readonly<Record<PauseReason, string>> = {
  approval: "Nobody answered the agent in time. It asks again when you continue.",
  quota:
    "The subscription is close to its limit. If you continue, stay here: it pauses again once you leave.",
  time: "Nobody watched for a long time, and Holt cannot tell how much quota is left.",
  restart: "Holt restarted while the agent was working.",
};

export function ChatView({
  sessionId,
  wsPath,
  onStatus,
  onLiveState,
  onTurnFinished,
  onContinued,
  initialModelState = null,
  session = null,
  onWorkStopped,
  notice,
  insertDraft = null,
  onUnauthorized,
  socketFactory,
  timers,
}: ChatViewProps) {
  const [logState, setLogState] = useState(EMPTY_CHAT_LOG);
  const { blocks } = logState;
  const [truncated, setTruncated] = useState(false);
  const [approvals, setApprovals] = useState<ReadonlyMap<string, ApprovalDto>>(new Map());
  const [streaming, setStreaming] = useState<{ text: string; model?: string | undefined } | null>(
    null,
  );
  // Gathers fast stream_delta packets to one render per animation frame (or timer when hidden).
  const streamBuf = useRef<{
    value: { text: string; model?: string | undefined } | null;
    dirty: boolean;
    rafId: number | null;
    bgTimer: ReturnType<typeof setTimeout> | null;
  }>({ value: null, dirty: false, rafId: null, bgTimer: null });
  const [liveModelState, setModelState] = useState<ChatModelState | null>(null);
  const [livePermission, setPermission] = useState<ChatPermissionState | null>(null);
  const [agent, setAgent] = useState("starting");
  const [queued, setQueued] = useState(0);
  const [queuedMessages, setQueuedMessages] = useState<readonly string[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [shown, setShown] = useState<Shown>("connecting");
  const [retryIn, setRetryIn] = useState<number | undefined>(undefined);
  const [draft, setDraftState] = useState(() => readChatDraft(sessionId));
  const [continueChoice, setContinueChoice] = useState<ChatModelChoice | null>(null);
  const [switchingTo, setSwitchingTo] = useState<ChatModelChoice | null>(null);
  const [sending, setSending] = useState(false);
  const [{ text: problem, blocked }, setProblemState] = useState<{
    text: string;
    /** What kept it from going on, and how that was asked for. */
    blocked?: { sessions: SessionDto[]; withText: boolean; goOn: boolean };
  }>({ text: "" });
  const setProblem = useCallback((text: string) => setProblemState({ text }), []);
  const [away, setAway] = useState(false);
  const [task, setTask] = useState<Task | null>(() => readTask(sessionId));
  const setDraft = useCallback(
    (value: string) => {
      setDraftState(value);
      if (value.trim() === "") {
        setTask(null);
        keepTask(sessionId, null);
      }
      writeChatDraft(sessionId, value);
    },
    [sessionId],
  );
  const connection = useRef<ChatConnection | undefined>(undefined);
  const lastSeq = useRef(0);
  const log = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  // The latest callbacks, so the socket is made once.
  const callbacks = useRef({ onStatus, onUnauthorized, onLiveState, onTurnFinished, onContinued });
  callbacks.current = { onStatus, onUnauthorized, onLiveState, onTurnFinished, onContinued };
  const unauthorized = useCallback(() => callbacks.current.onUnauthorized?.(), []);
  const connected = shown === "connected";
  const ended = shown === "disconnected" || agent === "ended" || agent === "error";
  const canContinue = ended && session?.can_continue === true;
  const paused = session?.paused ?? null;
  const attachments = useAttachments({
    // An ended chat takes no file yet: it gets it with the message that wakes it.
    sessionId: canContinue ? undefined : sessionId,
    disabled: (!connected || ended) && !canContinue ? true : sending,
    onUnauthorized: unauthorized,
  });

  const canAttach = (connected && !ended) || canContinue;
  const { addFiles, remove, items: attached } = attachments;
  useEffect(() => {
    const file = task?.file;
    if (file === undefined || !canAttach) return;
    for (const { localId, name } of attached) if (name === file.name) remove(localId);
    addFiles([toFile(file)]);
    setTask({ level: task?.level });
  }, [task, canAttach, attached, addFiles, remove]);

  useEffect(() => {
    callbacks.current.onLiveState?.({ agent, connection: shown });
  }, [agent, shown]);

  const cancelStreamFlush = useCallback((): void => {
    const buf = streamBuf.current;
    if (buf.rafId !== null) {
      cancelAnimationFrame(buf.rafId);
      buf.rafId = null;
    }
    if (buf.bgTimer !== null) {
      clearTimeout(buf.bgTimer);
      buf.bgTimer = null;
    }
  }, []);

  const flushStream = useCallback((): void => {
    cancelStreamFlush();
    const buf = streamBuf.current;
    if (!buf.dirty) return;
    buf.dirty = false;
    setStreaming(buf.value === null ? null : { ...buf.value });
  }, [cancelStreamFlush]);

  const setStreamNow = useCallback(
    (next: { text: string; model?: string | undefined } | null): void => {
      cancelStreamFlush();
      streamBuf.current.value = next;
      streamBuf.current.dirty = false;
      setStreaming(next);
    },
    [cancelStreamFlush],
  );

  const scheduleStreamFlush = useCallback((): void => {
    const buf = streamBuf.current;
    if (typeof document !== "undefined" && document.hidden) {
      // Animation frames pause in background tabs; flush on a short timer instead.
      if (buf.bgTimer === null) {
        buf.bgTimer = setTimeout(flushStream, 100);
      }
      return;
    }
    if (buf.rafId === null) {
      if (typeof requestAnimationFrame === "function") {
        buf.rafId = requestAnimationFrame(flushStream);
      } else {
        flushStream();
      }
    }
  }, [flushStream]);

  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibility = () => {
      if (!document.hidden && streamBuf.current.dirty) flushStream();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancelStreamFlush();
    };
  }, [cancelStreamFlush, flushStream]);

  const receive = useCallback(
    (message: ChatServerMessage): void => {
      switch (message.type) {
        case "replay":
          // Everything, again: what is shown is replaced, so nothing is shown twice.
          lastSeq.current = message.events.reduce((max, stored) => Math.max(max, stored.seq), 0);
          setLogState(buildChatLog(message.events));
          setTruncated(message.truncated === true);
          setApprovals(
            new Map((message.approvals ?? []).map((approval) => [approval.id, approval])),
          );
          setStreamNow(message.streaming ?? null);
          setModelState(message.model_state ?? null);
          setPermission(message.permission ?? null);
          setAgent(message.status);
          setQueued(message.queued_count);
          setQueuedMessages(message.queued_messages ?? []);
          if (message.queued_count === 0) setQueueOpen(false);
          setSwitchingTo(null);
          setProblem("");
          break;
        case "event":
          if (message.event.seq > lastSeq.current) {
            lastSeq.current = message.event.seq;
            const { type } = message.event;
            if (type === "assistant_text" || type === "result" || type === "error") {
              setStreamNow(null);
            } else if (streamBuf.current.dirty) {
              flushStream();
            }
            if (type === "result") callbacks.current.onTurnFinished?.();
            const next = message.event;
            setLogState((current) => appendChatEvent(current, next, CHAT_MAX_STORED_EVENTS));
          }
          break;
        case "stream":
          setStreamNow({ text: message.text, model: message.model });
          break;
        case "stream_delta": {
          const previous = streamBuf.current.value;
          streamBuf.current.value = {
            text: (previous?.text ?? "") + message.delta,
            model: message.model ?? previous?.model,
          };
          streamBuf.current.dirty = true;
          scheduleStreamFlush();
          break;
        }
        case "model_state":
          setModelState({
            active: message.active,
            pending: message.pending ?? null,
            providers: message.providers,
          });
          setSwitchingTo(null);
          setContinueChoice(null);
          break;
        case "permission":
          setPermission(message.state);
          break;
        case "approval": {
          // The newest word on a request wins, whoever gave it.
          const { approval } = message;
          setApprovals((current) => new Map(current).set(approval.id, approval));
          break;
        }
        case "status":
          if (message.state === "idle" && streamBuf.current.dirty) {
            flushStream();
          } else if (message.state === "ended" || message.state === "error") {
            setStreamNow(null);
          }
          setAgent(message.state);
          setQueued(message.queued_count);
          setQueuedMessages(message.queued_messages ?? []);
          if (message.queued_count === 0) setQueueOpen(false);
          if (message.state === "ended" || message.state === "error") {
            callbacks.current.onTurnFinished?.();
          }
          break;
        case "error":
          setSwitchingTo(null);
          setProblem(PROBLEMS[message.reason] ?? "The chat reported a problem.");
          break;
      }
    },
    [flushStream, scheduleStreamFlush, setStreamNow],
  );

  useEffect(() => {
    setLogState(EMPTY_CHAT_LOG);
    setTruncated(false);
    setApprovals(new Map());
    setStreamNow(null);
    setModelState(null);
    setPermission(null);
    lastSeq.current = 0;
    // A notification opens the chat at a request: that card is shown, not the newest line.
    follow.current = !window.location.hash.startsWith("#approval-");
    setAgent("starting");
    setQueued(0);
    setQueuedMessages([]);
    setQueueOpen(false);
    setDraftState(readChatDraft(sessionId));
    setTask(readTask(sessionId));
    setContinueChoice(null);
    setSwitchingTo(null);
    setProblem("");
    const path = wsPath ?? chatPath(sessionId);
    const next = new ChatConnection({
      url: socketUrl(path, window.location),
      ...(socketFactory === undefined ? {} : { socketFactory }),
      ...(timers === undefined ? {} : { timers }),
      onStatus: (status, detail) => {
        setShown(status);
        setRetryIn(detail.retryInSeconds);
        if (status === "disconnected") {
          setStreamNow(null);
          if (detail.closeCode === TERMINAL_CLOSE_SIGNED_OUT) callbacks.current.onUnauthorized?.();
          else if (detail.closeCode === 4429) {
            setProblem(PROBLEMS["too many viewers"]!);
          }
        }
        callbacks.current.onStatus?.(status);
      },
      onMessage: receive,
    });
    connection.current = next;
    setShown("connecting");
    next.connect();
    return () => {
      cancelStreamFlush();
      next.close();
      connection.current = undefined;
    };
  }, [sessionId, wsPath, socketFactory, timers, receive, cancelStreamFlush, setStreamNow]);

  const lastInsertedId = useRef<number | null>(null);
  // After the reading of the kept draft above, which would take the place of it.
  useEffect(() => {
    if (insertDraft === null || insertDraft.id === lastInsertedId.current) return;
    lastInsertedId.current = insertDraft.id;
    const isTask = insertDraft.level !== undefined;
    const replaced = isTask ? lastTask : "";
    if (isTask) {
      lastTask = insertDraft.text;
      const { file, level } = insertDraft;
      setTask({ file, level });
      keepTask(sessionId, { file, level });
    }
    setDraftState((current) => {
      const next =
        current.trim() === "" || current === replaced
          ? insertDraft.text
          : `${current}\n\n${insertDraft.text}`;
      writeChatDraft(sessionId, next);
      return next;
    });
    input.current?.focus();
  }, [insertDraft, sessionId]);

  const toLatest = useCallback((): void => {
    const element = log.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
  }, []);

  const permission = livePermission?.permission ?? session?.permission;
  // Work is not held back by Read only, and takes no more than that from what the owner chose.
  const wanted =
    task?.level === "read"
      ? "read"
      : task?.level === "full" && permission === "read" && session !== null
        ? limitPermission("full", session)
        : permission;
  const changesLevel = wanted !== permission;
  // Before it is painted, so that streamed text never shows out of place first. An approval card
  // has more to say once the permission is known.
  useLayoutEffect(() => {
    if (follow.current) toLatest();
  }, [blocks, streaming, approvals, agent, permission, toLatest]);

  // The log shrinks when a phone's keyboard opens: keep the newest lines in sight.
  useEffect(() => {
    const element = log.current;
    if (element === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      if (follow.current) toLatest();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [toLatest]);

  // A typeface that arrives late moves the words a little, which is not the owner scrolling up.
  useEffect(() => {
    const fonts = fontsOf();
    const onLoaded = () => {
      if (follow.current) toLatest();
    };
    fonts?.addEventListener("loadingdone", onLoaded);
    return () => fonts?.removeEventListener("loadingdone", onLoaded);
  }, [toLatest]);

  // The composer grows with what is typed, up to a few lines.
  const watchInput = useFitInput(input, draft, INPUT_MAX_PX);

  const modelState = liveModelState ?? initialModelState;
  const providers = useMemo(() => modelState?.providers ?? [], [modelState]);
  const approvalProps = useMemo<Approvals>(
    () => ({
      byId: approvals,
      level: permission,
      onUpdate: (approval) =>
        setApprovals((current) => new Map(current).set(approval.id, approval)),
      onUnauthorized: unauthorized,
    }),
    [approvals, permission, unauthorized],
  );
  // True once the history has arrived: the server takes nothing before that.
  const working = agent === "working" || agent === "waiting";
  const tooBig = textBytes(draft) > CHAT_MAX_USER_MESSAGE_BYTES;
  const choice = canContinue
    ? (continueChoice ?? modelState?.pending ?? modelState?.active)
    : (modelState?.pending ?? modelState?.active);
  const pending = modelState?.pending ?? null;
  const answering = formatModelLabel(
    streaming?.model ?? modelState?.active.model,
    providers,
    modelState?.active.provider,
  );
  const provider = providers.find((group) => group.provider === modelState?.active.provider)?.label;
  const canSend =
    (canContinue || (connected && !ended)) &&
    !sending &&
    !tooBig &&
    !attachments.hasFailed &&
    // What runs now keeps the level it was begun with.
    !(changesLevel && working) &&
    (draft.trim() !== "" || attachments.items.length > 0);

  /**
   * Makes a paused or ended chat go on: with a message of the owner's, or, for `goOn`, with what
   * a pause cut short. With neither, the agent is only started.
   */
  const continueWith = async (text: string, goOn = false): Promise<void> => {
    const options = { onUnauthorized: unauthorized };
    setSending(true);
    setProblem("");
    try {
      let attachmentIds: string[] = [];
      if (attachments.items.length > 0) {
        const uploaded = await attachments.waitForUploads();
        if (!uploaded.ok) {
          setProblem(uploaded.reason);
          return;
        }
        attachmentIds = uploaded.ids;
      }
      await postContinueSession(sessionId, goOn, options, continueChoice ?? undefined);
      setContinueChoice(null);
      try {
        if (text !== "" || attachmentIds.length > 0) {
          await applyLevel();
          await postChatMessage(sessionId, { text, attachment_ids: attachmentIds }, options);
          setDraft("");
          if (attachmentIds.length > 0) attachments.clear();
        }
        follow.current = true;
        setAway(false);
      } finally {
        // The chat runs again, whatever became of the message.
        if (ended) connection.current?.connect();
        callbacks.current.onContinued?.();
      }
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) return unauthorized();
      setProblemState({
        text:
          failure instanceof ApiResponseError && failure.detail
            ? failure.detail
            : "The chat could not be continued.",
        blocked: { sessions: blockersOf(failure), withText: text !== "", goOn },
      });
    } finally {
      setSending(false);
    }
  };

  /** Before the message that needs it. When it fails, nothing is sent. */
  const applyLevel = async (): Promise<void> => {
    if (changesLevel && wanted !== undefined) await putChatPermission(sessionId, wanted);
  };

  const send = (event?: FormEvent): void => {
    event?.preventDefault();
    const text = draft.trim();
    if (!canSend) return;
    if (canContinue) {
      if (text !== "" || attachments.items.length > 0) void continueWith(text);
      return;
    }
    if (attachments.items.length === 0 && !changesLevel) {
      if (text === "") return;
      if (connection.current?.send({ type: "user_message", text }) === true) {
        setDraft("");
        setProblem("");
        follow.current = true;
        setAway(false);
        if (paused !== null) callbacks.current.onContinued?.();
      }
      return;
    }
    setSending(true);
    setProblem("");
    void (async () => {
      const uploaded = await attachments.waitForUploads();
      if (!uploaded.ok) {
        setSending(false);
        setProblem(uploaded.reason);
        return;
      }
      if (text === "" && uploaded.ids.length === 0) {
        setSending(false);
        return;
      }
      try {
        await applyLevel();
        await postChatMessage(
          sessionId,
          { text, attachment_ids: uploaded.ids },
          { onUnauthorized: unauthorized },
        );
        setDraft("");
        attachments.clear();
        setProblem("");
        setSending(false);
        follow.current = true;
        setAway(false);
        if (paused !== null) callbacks.current.onContinued?.();
      } catch (failure: unknown) {
        if (failure instanceof UnauthorizedError) {
          unauthorized();
          return;
        }
        setSending(false);
        setProblem(
          failure instanceof ApiResponseError && failure.detail
            ? failure.detail
            : "That message could not be sent.",
        );
      }
    })();
  };

  const select = (next: ChatModelChoice): void => {
    if (canContinue) {
      setContinueChoice(next);
      setProblem("");
      return;
    }
    const sent = connection.current?.send({
      type: "set_model",
      provider: next.provider,
      model: next.model,
      effort: next.effort ?? null,
    });
    if (sent === true) {
      setProblem("");
      if (modelState?.active.provider !== next.provider) setSwitchingTo(next);
    }
  };

  // What is shown changes when the server says so, over the socket.
  const selectPermission = (level: ChatPermission): void => {
    setProblem("");
    setTask((current) => current && { file: current.file });
    const kept = readTask(sessionId);
    if (kept !== null) keepTask(sessionId, { file: kept.file });
    putChatPermission(sessionId, level).catch((failure: unknown) => {
      if (failure instanceof UnauthorizedError) return unauthorized();
      setProblem(
        failure instanceof ApiResponseError && failure.detail
          ? failure.detail
          : "The permission could not be changed.",
      );
    });
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (!isSendKey(event)) return;
    event.preventDefault();
    send();
  };

  return (
    <section className="chat-view" aria-label="Chat">
      <div
        className="chat-log"
        ref={log}
        role="log"
        aria-label="Conversation"
        tabIndex={0}
        onScroll={(event) => {
          const element = event.currentTarget;
          const below = element.scrollHeight - element.scrollTop - element.clientHeight;
          // Up, by however little, is to read on there: new words must not pull it back down.
          // Told late of what `toLatest` did: there may be more under it by now.
          if (element.scrollTop === lastTop.current) return;
          // Nor is it to read on when a typeface that arrives moves the words.
          const up = element.scrollTop < lastTop.current && fontsOf()?.status !== "loading";
          lastTop.current = element.scrollTop;
          follow.current = below < (up ? 2 : FOLLOW_PX);
          setAway(!follow.current);
        }}
      >
        <div className="chat-log-inner">
          {truncated ? <p className="chat-hint">Older messages are not shown.</p> : null}
          {notice === undefined ? null : <p className="chat-hint">{notice}</p>}
          {blocks.length === 0 && streaming === null && !working ? (
            <div className="chat-empty">
              <p>
                {connected
                  ? "No messages yet. Ask the agent about this item."
                  : "Opening the chat…"}
              </p>
              {connected && !ended ? (
                <div className="chat-starters" role="group" aria-label="Suggested messages">
                  {STARTERS.map((text) => (
                    <button
                      key={text}
                      type="button"
                      className="chat-starter"
                      onClick={() => {
                        setDraft(text);
                        input.current?.focus();
                      }}
                    >
                      {text}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <NotesProject value={session?.project ?? null}>
            <ChatHistoryList blocks={blocks} approvals={approvalProps} providers={providers} />
          </NotesProject>
          {streaming === null ? null : <StreamingMessage text={streaming.text} />}
          {working && connected ? (
            <p className="chat-working" role="status">
              <span className="chat-working-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              {agent === "waiting"
                ? "Waiting for your approval"
                : `${answering ?? "The agent"} is working`}
            </p>
          ) : null}
        </div>
      </div>
      <form className="chat-composer" onSubmit={send}>
        <div className="chat-composer-inner">
          {away ? (
            <button
              type="button"
              className="chat-jump"
              onClick={() => {
                follow.current = true;
                setAway(false);
                toLatest();
              }}
            >
              <ChevronDownIcon />
              Latest
            </button>
          ) : null}
          {problem === "" ? null : (
            <p className="chat-error" role="alert">
              {problem}
            </p>
          )}
          {blocked === undefined || blocked.sessions.length === 0 ? null : (
            <Blockers
              sessions={blocked.sessions}
              action="Stop and continue"
              onStopped={() =>
                void continueWith(blocked.withText ? draft.trim() : "", blocked.goOn)
              }
              onUnauthorized={unauthorized}
            />
          )}
          {tooBig ? (
            <p className="chat-error" role="alert">
              That message is too long to send.
            </p>
          ) : null}
          {shown === "reconnecting" ? (
            <p className="chat-hint" role="status">
              Connection lost. Reconnecting
              {retryIn === undefined ? "…" : ` in ${String(retryIn)}s…`}
            </p>
          ) : null}
          {switchingTo === null || ended ? null : (
            <p className="chat-pending" role="status" data-testid="model-switching-note">
              Switching to{" "}
              {formatModelLabel(switchingTo.model, providers, switchingTo.provider) ??
                switchingTo.provider}
              …
            </p>
          )}
          {pending === null || ended ? null : (
            <p className="chat-pending" role="status" data-testid="model-pending-note">
              Applies to next turn: {formatModelLabel(pending.model, providers, pending.provider)} ·{" "}
              {formatEffortLabel(pending.effort)}
            </p>
          )}
          {permission === undefined || livePermission?.next_turn !== true || ended ? null : (
            <p className="chat-pending" role="status" data-testid="permission-pending-note">
              {CHAT_PERMISSION_NAMES[permission]} starts with the next reply.{" "}
              {provider ?? "The agent"} cannot change it during this one
              {permission === "read" ? "; press Stop to end it now." : "."}
            </p>
          )}
          {changesLevel && wanted !== undefined ? (
            <p className="chat-pending" role="status">
              {working
                ? "The agent is still at work. Send this once it is done: it"
                : "This message"}{" "}
              switches the chat to {CHAT_PERMISSION_NAMES[wanted]}.
            </p>
          ) : null}
          {paused !== null && (ended || !sending) ? (
            <div className="pause-strip" role="status">
              <p>
                <strong>Paused.</strong>{" "}
                {sending ? "Starting the agent again…" : PAUSE_TEXTS[paused.reason]}
              </p>
              <button
                type="button"
                className="btn-primary"
                disabled={sending}
                onClick={() => void continueWith("", true)}
              >
                Continue
              </button>
            </div>
          ) : canContinue && !sending && session?.end_reason === "idle" ? (
            <div className="pause-strip" data-kind="idle" role="status">
              <p>The agent is off to free memory. Your message starts it again.</p>
              <button type="button" className="btn-secondary" onClick={() => void continueWith("")}>
                Start now
              </button>
            </div>
          ) : canContinue ? (
            <p className="chat-hint" role="status">
              {sending
                ? "Starting the agent again…"
                : "The agent is not running. Send a message to pick up where you left off."}
            </p>
          ) : null}
          {session?.work !== undefined && session.work.length > 0 ? (
            <RunningWorkStrip
              sessionId={sessionId}
              work={session.work}
              {...(onWorkStopped === undefined ? {} : { onStopped: onWorkStopped })}
              onUnauthorized={unauthorized}
            />
          ) : null}
          {ended && !canContinue ? (
            <p className="chat-ended" role="status">
              This chat has ended.
            </p>
          ) : (
            <div
              className="chat-composer-box"
              data-drag-over={attachments.dragOver ? "true" : undefined}
              onDragEnter={attachments.onDragEnter}
              onDragOver={attachments.onDragOver}
              onDragLeave={attachments.onDragLeave}
              onDrop={attachments.onDrop}
            >
              <AttachmentList
                items={attachments.items}
                limitNote={attachments.limitNote}
                disabled={sending}
                onRemove={attachments.remove}
              />
              <textarea
                ref={watchInput}
                className="chat-input"
                aria-label="Message"
                rows={1}
                value={draft}
                readOnly={sending}
                placeholder={
                  canContinue
                    ? "Message the agent to continue…"
                    : working
                      ? "Queue a message…"
                      : "Message the agent…"
                }
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={onKeyDown}
                onPaste={attachments.onPaste}
              />
              {queueOpen && queued > 0 ? (
                <div className="chat-queue-panel" role="region" aria-label="Queued messages">
                  <div className="chat-queue-head">
                    <span>
                      {queued} queued {queued === 1 ? "message" : "messages"}
                    </span>
                    <button
                      type="button"
                      className="chat-queue-clear"
                      onClick={() => {
                        connection.current?.send({ type: "clear_queue" });
                        setQueueOpen(false);
                      }}
                    >
                      Clear
                    </button>
                  </div>
                  {queuedMessages.length > 0 ? (
                    <ol className="chat-queue-list">
                      {queuedMessages.map((text, index) => (
                        <li key={index}>{text}</li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              ) : null}
              <div className="chat-composer-bar">
                <AttachButton
                  disabled={((!connected || ended) && !canContinue) || sending}
                  onFiles={attachments.addFiles}
                />
                {modelState !== null && choice !== undefined ? (
                  <ModelPicker
                    providers={providers}
                    choice={choice}
                    disabled={((!connected || ended) && !canContinue) || sending}
                    onSelect={select}
                  />
                ) : null}
                {session === null || wanted === undefined ? null : (
                  <PermissionPicker
                    level={wanted}
                    mode={session.mode}
                    fullProblem={fullAccessProblem(session)}
                    disabled={!connected || ended}
                    onSelect={selectPermission}
                  />
                )}
                <div className="chat-composer-actions">
                  {queued > 0 ? (
                    <button
                      type="button"
                      className="chat-queued"
                      data-testid="queued"
                      aria-expanded={queueOpen}
                      onClick={() => setQueueOpen((open) => !open)}
                    >
                      {queued} queued
                    </button>
                  ) : null}
                  {working && connected ? (
                    <button
                      type="button"
                      className="chat-round chat-stop"
                      aria-label="Stop"
                      title="Stop this turn"
                      onClick={() => connection.current?.send({ type: "cancel" })}
                    >
                      <StopIcon />
                    </button>
                  ) : null}
                  <button
                    type="submit"
                    className="chat-round chat-send"
                    aria-label={sending ? "Sending" : working ? "Queue" : "Send"}
                    title={sending ? "Sending…" : working ? "Queue for the next turn" : "Send"}
                    disabled={!canSend}
                  >
                    <SendIcon />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </form>
    </section>
  );
}
