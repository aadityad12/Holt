/**
 * The chat of an agent session: messages as bubbles, tools as cards that open on
 * a tap, and a composer pinned above the soft keyboard. It knows nothing of
 * where the session came from: give it a session id (or a socket path) and it
 * shows that chat, so a general-purpose chat reuses it as it is.
 *
 * Everything the agent wrote is shown as text. Messages go through
 * SafeMarkdown; tool input, tool output and diffs are plain text in <pre>.
 */
import {
  CHAT_MAX_USER_MESSAGE_BYTES,
  CHAT_MAX_STORED_EVENTS,
  chatPath,
  TERMINAL_CLOSE_SIGNED_OUT,
  type ApprovalDto,
  type ChatEvent,
  type ChatServerMessage,
  type StoredChatEvent,
} from "@holt/shared";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ChatConnection, socketUrl } from "../chat/connection.js";
import type { ConnectionStatus, SocketLike, TimerApi } from "../terminal/connection.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { DiffView } from "./DiffView.js";
import { SafeMarkdown } from "./SafeMarkdown.js";

export interface ChatViewProps {
  /** `holt-` and eight hex digits; the socket is `/ws/chat/<id>`. */
  sessionId: string;
  /** Another socket path of this origin, for a chat that is not a session. */
  wsPath?: string;
  /** Told when the connection comes up, drops, or ends for good, and when the agent's state changes. */
  onStatus?: (status: ConnectionStatus) => void;
  /** The sign-in ended. */
  onUnauthorized?: () => void;
  /** Tests bring their own socket and timers. */
  socketFactory?: (url: string) => SocketLike;
  timers?: TimerApi;
}

type Shown = ConnectionStatus | "connecting";

const STATE_LABELS: Record<string, string> = {
  starting: "Starting",
  idle: "Ready",
  working: "Working",
  waiting: "Waiting for approval",
  ended: "Ended",
  error: "Error",
};

const textBytes = (text: string): number => new TextEncoder().encode(text).length;

/** One thing in the log: an event, or a tool's use joined with its result. */
type Item =
  | { kind: "event"; stored: StoredChatEvent }
  | {
      kind: "tool";
      seq: number;
      use: Extract<ChatEvent, { type: "tool_use" }> | undefined;
      result: Extract<ChatEvent, { type: "tool_result" }> | undefined;
      id: string;
    };

/** Joins each tool_result to the tool_use of the same id; the rest stay as they came. */
export function toItems(events: readonly StoredChatEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Extract<Item, { kind: "tool" }>>();
  for (const stored of events) {
    const { event } = stored;
    if (event.type === "tool_use") {
      const item: Extract<Item, { kind: "tool" }> = {
        kind: "tool",
        seq: stored.seq,
        use: event,
        result: undefined,
        id: event.id,
      };
      tools.set(event.id, item);
      items.push(item);
    } else if (event.type === "tool_result") {
      const joined = tools.get(event.id);
      if (joined !== undefined && joined.result === undefined) {
        joined.result = event;
      } else {
        items.push({ kind: "tool", seq: stored.seq, use: undefined, result: event, id: event.id });
      }
    } else if (event.type !== "status") {
      items.push({ kind: "event", stored });
    }
  }
  return items;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 90 ? `${line.slice(0, 90)}…` : line;
}

function ToolCard({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const { use, result } = item;
  const name = use?.name ?? "Tool";
  const summary = oneLine(use?.input_summary ?? result?.output_summary ?? "");
  const status = result === undefined ? "running" : result.ok ? "ok" : "failed";
  const label = { running: "Running", ok: "Done", failed: "Failed" }[status];
  return (
    <div className="chat-tool" data-status={status}>
      <button
        type="button"
        className="chat-tool-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="chat-tool-name">{name}</span>
        <span className="chat-tool-summary">{summary}</span>
        <span className={`chat-badge chat-badge-${status}`}>{label}</span>
      </button>
      {open ? (
        <div className="chat-tool-body">
          {use === undefined ? null : (
            <>
              <p className="chat-tool-label">Input</p>
              <pre className="chat-pre">
                <code>{use.input_summary}</code>
              </pre>
              {use.diff === undefined ? null : <DiffView diff={use.diff} />}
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
}

interface Approvals {
  /** The requests of the session by Holt's id for them. */
  byId: ReadonlyMap<string, ApprovalDto>;
  onUpdate: (approval: ApprovalDto) => void;
  onUnauthorized: (() => void) | undefined;
}

function EventRow({ event, approvals }: { event: ChatEvent; approvals: Approvals }) {
  switch (event.type) {
    case "user_message":
      return (
        <div className="chat-row chat-row-user">
          <div className="chat-bubble chat-bubble-user">
            <SafeMarkdown showHtml>{event.text}</SafeMarkdown>
          </div>
        </div>
      );
    case "assistant_text":
      return (
        <div className="chat-row chat-row-assistant">
          <div className="chat-bubble chat-bubble-assistant">
            <SafeMarkdown showHtml>{event.text}</SafeMarkdown>
          </div>
        </div>
      );
    case "assistant_thinking_summary":
      return (
        <details className="chat-thinking">
          <summary>Thinking</summary>
          <SafeMarkdown showHtml>{event.summary}</SafeMarkdown>
        </details>
      );
    case "permission_request": {
      const approval =
        event.approval_id === undefined ? undefined : approvals.byId.get(event.approval_id);
      if (approval !== undefined) {
        return (
          <ApprovalCard
            approval={approval}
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
    case "result":
      return (
        <p className="chat-result">
          Turn done · {(event.duration / 1000).toFixed(1)}s · {event.turns} turn
          {event.turns === 1 ? "" : "s"}
          {event.cost === undefined ? "" : ` · $${event.cost.toFixed(2)}`}
        </p>
      );
    case "error":
      return (
        <p className="chat-error" role="alert">
          {event.message}
        </p>
      );
    default:
      return null;
  }
}

export function ChatView({
  sessionId,
  wsPath,
  onStatus,
  onUnauthorized,
  socketFactory,
  timers,
}: ChatViewProps) {
  const [events, setEvents] = useState<StoredChatEvent[]>([]);
  const [approvals, setApprovals] = useState<ReadonlyMap<string, ApprovalDto>>(new Map());
  const [agent, setAgent] = useState("starting");
  const [queued, setQueued] = useState(0);
  const [shown, setShown] = useState<Shown>("connecting");
  const [retryIn, setRetryIn] = useState<number | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState("");
  const [over, setOver] = useState(false);
  const connection = useRef<ChatConnection | undefined>(undefined);
  const lastSeq = useRef(0);
  const log = useRef<HTMLDivElement | null>(null);
  const stuck = useRef(true);
  // The latest callbacks, so the socket is made once.
  const callbacks = useRef({ onStatus, onUnauthorized });
  callbacks.current = { onStatus, onUnauthorized };

  const receive = useCallback((message: ChatServerMessage): void => {
    switch (message.type) {
      case "replay":
        // Everything, again: what is shown is replaced, so nothing is shown twice.
        lastSeq.current = message.events.reduce((max, stored) => Math.max(max, stored.seq), 0);
        setEvents(message.events);
        setApprovals(new Map((message.approvals ?? []).map((approval) => [approval.id, approval])));
        setAgent(message.status);
        setQueued(message.queued_count);
        setProblem("");
        break;
      case "event":
        if (message.event.seq > lastSeq.current) {
          lastSeq.current = message.event.seq;
          const next = message.event;
          setEvents((current) => [...current, next].slice(-CHAT_MAX_STORED_EVENTS));
        }
        break;
      case "approval": {
        // The newest word on a request wins, whoever gave it.
        const { approval } = message;
        setApprovals((current) => new Map(current).set(approval.id, approval));
        break;
      }
      case "status":
        setAgent(message.state);
        setQueued(message.queued_count);
        break;
      case "error":
        setProblem(
          {
            queue_full: "Too many messages are waiting. Wait for the agent.",
            message_too_big: "That message is too long.",
            session_ended: "The session has ended.",
            bad_message: "That could not be sent.",
          }[message.reason] ?? "The chat reported a problem.",
        );
        break;
    }
  }, []);

  useEffect(() => {
    setOver(false);
    setEvents([]);
    setApprovals(new Map());
    lastSeq.current = 0;
    setAgent("starting");
    setQueued(0);
    setProblem("");
    const path = wsPath ?? chatPath(sessionId);
    const url = socketUrl(path, window.location);
    const next = new ChatConnection({
      url,
      ...(socketFactory === undefined ? {} : { socketFactory }),
      ...(timers === undefined ? {} : { timers }),
      onStatus: (status, detail) => {
        setShown(status);
        setRetryIn(detail.retryInSeconds);
        if (status === "disconnected") {
          setOver(true);
          if (detail.closeCode === TERMINAL_CLOSE_SIGNED_OUT) callbacks.current.onUnauthorized?.();
        }
        callbacks.current.onStatus?.(status);
      },
      onMessage: receive,
    });
    connection.current = next;
    setShown("connecting");
    next.connect();
    return () => {
      next.close();
      connection.current = undefined;
    };
  }, [sessionId, wsPath, socketFactory, timers, receive]);

  // Stay at the bottom while the owner has not scrolled up.
  useEffect(() => {
    const element = log.current;
    if (element !== null && stuck.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [events]);

  const items = useMemo(() => toItems(events), [events]);
  const approvalProps = useMemo<Approvals>(
    () => ({
      byId: approvals,
      onUpdate: (approval) =>
        setApprovals((current) => new Map(current).set(approval.id, approval)),
      onUnauthorized: callbacks.current.onUnauthorized,
    }),
    [approvals],
  );
  const connected = shown === "connected";
  const ended = over || agent === "ended" || agent === "error";
  const working = agent === "working" || agent === "waiting";
  const tooBig = textBytes(draft) > CHAT_MAX_USER_MESSAGE_BYTES;

  const send = (event?: FormEvent): void => {
    event?.preventDefault();
    const text = draft.trim();
    if (text === "" || tooBig || !connected || ended) return;
    if (connection.current?.send({ type: "user_message", text }) === true) {
      setDraft("");
      setProblem("");
    }
  };

  const connectionLabel =
    shown === "reconnecting"
      ? retryIn === undefined
        ? "Reconnecting"
        : `Reconnecting (retry in ${String(retryIn)}s)`
      : shown === "connected"
        ? "Connected"
        : shown === "connecting"
          ? "Connecting"
          : "Disconnected";

  return (
    <section className="chat-view" aria-label="Chat">
      <header className="chat-status">
        <span className="chat-conn" data-status={shown} role="status">
          {connectionLabel}
        </span>
        <span className="chat-agent" data-state={agent}>
          {STATE_LABELS[agent] ?? agent}
        </span>
        {queued > 0 ? (
          <span className="chat-queued" data-testid="queued">
            {queued} queued
          </span>
        ) : null}
        {working && connected ? (
          <button
            type="button"
            className="btn-secondary chat-cancel"
            onClick={() => connection.current?.send({ type: "cancel" })}
          >
            Stop turn
          </button>
        ) : null}
      </header>
      <div
        className="chat-log"
        ref={log}
        role="log"
        aria-live="polite"
        onScroll={(event) => {
          const el = event.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {items.length === 0 ? (
          <p className="chat-empty">
            {connected ? "No messages yet. Say something below." : "Waiting for the chat…"}
          </p>
        ) : (
          items.map((item) =>
            item.kind === "tool" ? (
              <ToolCard key={`tool-${item.seq}`} item={item} />
            ) : (
              <EventRow key={item.stored.seq} event={item.stored.event} approvals={approvalProps} />
            ),
          )
        )}
      </div>
      {problem === "" ? null : (
        <p className="chat-error" role="alert">
          {problem}
        </p>
      )}
      <form className="chat-composer" onSubmit={send}>
        <textarea
          className="chat-input"
          aria-label="Message"
          rows={2}
          value={draft}
          disabled={ended}
          placeholder={
            ended
              ? "This chat has ended"
              : working
                ? "The agent is working. Your message will wait its turn."
                : "Message the agent"
          }
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              send();
            }
          }}
        />
        <button
          type="submit"
          className="btn-primary chat-send"
          disabled={ended || !connected || draft.trim() === "" || tooBig}
        >
          {working ? "Queue" : "Send"}
        </button>
      </form>
      {tooBig ? (
        <p className="chat-error" role="alert">
          That message is too long to send.
        </p>
      ) : null}
    </section>
  );
}
