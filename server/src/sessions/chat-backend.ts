import type { AgentState, ChatEffort, ChatPermission, SessionMode } from "@holt/shared";
import type { StoredAttachmentRecord } from "../chat/attachments.js";
import type { ChatKind } from "./providers.js";
import type { TmuxSessionInfo } from "./runner.js";

/** What the session manager gives the chat to start the runner of a session. */
export interface ChatStartRequest {
  id: string;
  /** The clone the agent works in. */
  dir: string;
  mode: SessionMode;
  /** The provider name (e.g. "claude"). */
  provider?: string;
  /** The agent CLI (`claude`, `codex`, or `agy`) and the arguments the provider adds to its own. */
  command: string;
  args: readonly string[];
  /** OSS_* and HOLT_SESSION_* variables only: the runner refuses any other. */
  env: Readonly<Record<string, string>>;
  /** Chosen model for this chat session, or null for the CLI default. */
  model?: string | null;
  /** Chosen effort level for this chat session, or null for the CLI default. */
  effort?: ChatEffort | null;
  /** What the agent may do without asking. */
  permission: ChatPermission;
  /** First prompt sent once automatically when the runner becomes ready. */
  initialPrompt?: string;
  /** Stored attachments already on disk for the opening message of a general chat. */
  initialAttachments?: readonly StoredAttachmentRecord[];
  /** The opening is a user message already recorded in this general chat. */
  general?: true;
  /** A general chat that works in a project's folder, not in a private one. */
  project?: true;
  /** The chat ran before and ended: the agent is given what was said, with the next message. */
  continued?: true;
  /** The provider's own conversation to pick up instead, when it is known. */
  conversation?: string;
  /** The agent is told to finish the turn that a pause or a restart cut short. */
  goOn?: true;
  /** Short note shown in the log for the automatic start turn. */
  initialPromptLabel?: string;
  /** The opening prompt of another provider, for a chat switched before it went out. */
  openingFor?: (provider: string) => string | undefined;
  /** What an agent joining later must know of the session beyond what was said. */
  about?: (cli: ChatKind) => string;
}

/**
 * The part of the chat the session manager needs, as `SessionRunner` is the part
 * of tmux: starting the runner of a chat session, stopping it, and asking if it lives.
 */
export interface ChatBackend {
  start(request: ChatStartRequest): Promise<void>;
  /** Ends the runner. Fine when it is gone. */
  stop(id: string): Promise<void>;
  /** `missing` when this process holds no runner of that session (after a restart). */
  status(id: string): TmuxSessionInfo;
  /** What the viewers of a chat are told its agent does; undefined while none runs. */
  agentState(id: string): AgentState | undefined;
  /** Whether a turn runs, or something waits to be sent. */
  working(id: string): boolean;
  /** Pauses the work at the next point where no step is cut. Asked again, it changes nothing. */
  pause(id: string, reason: "quota" | "time"): void;
  /** The owner is back: takes back a pause that has not happened yet. */
  keepWorking(id: string): void;
  /** The work of a paused chat goes on; `goOn` as in `ChatStartRequest`. */
  resume(id: string, goOn: boolean): void;
  /** How long a chat has had nothing to do; undefined when it has, or somebody watches it. */
  quietFor(id: string): number | undefined;
  /**
   * Ends the runner of a chat that has had nothing to do for `quietMs`, and keeps what waits to
   * be sent. Undefined, with nothing done, when it is not so. Decided in one step, so a message
   * comes either before it, and the chat stays, or after it, and the chat has ended.
   */
  rest(id: string, quietMs: number): Promise<void> | undefined;
}
