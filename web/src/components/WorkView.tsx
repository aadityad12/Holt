/**
 * One agent session: its state and controls, a panel about the work, and the
 * agent's terminal and the owner shell as tabs. It knows nothing about where
 * work items come from: the panel is handed in.
 */
import { isActiveSessionStatus, type SessionDto, type UsageSessionResponse } from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ApiResponseError,
  fetchSession,
  fetchSessionUsage,
  postCleanup,
  postStopSession,
  UnauthorizedError,
} from "../api.js";
import { TerminalView } from "../terminal/TerminalView.js";
import { ChatView } from "./ChatView.js";
import { CleanupConfirm } from "./CleanupConfirm.js";
import { OwnerShellTab } from "./OwnerShellTab.js";
import { PublishSheet, type PublishState } from "./PublishSheet.js";
import { SessionApprovals } from "./SessionApprovals.js";
import {
  formatRuntime,
  formatSessionEndDetail,
  SESSION_STATUS_LABELS,
  SessionRuntime,
} from "./session-status.js";
import { formatCostUsd, formatTokens } from "./UsagePage.js";

export { formatRuntime };

/** How often an active session's state is read again. */
const SESSION_POLL_MS = 5000;

type Tab = "chat" | "agent" | "shell";
/** A terminal session: the agent's screen and the owner shell. */
const TERMINAL_TABS: readonly { id: Tab; label: string }[] = [
  { id: "agent", label: "Agent" },
  { id: "shell", label: "Owner shell" },
];
/** A chat session has no screen of its own: the raw terminal is the owner shell, in the clone. */
const CHAT_TABS: readonly { id: Tab; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "shell", label: "Terminal" },
];

export interface WorkViewProps {
  sessionId: string;
  onUnauthorized: () => void;
  /** Dispatches the app-specific drop action (e.g. Scout `unpair`). */
  onDrop?: (key: string) => Promise<unknown>;
  /** The panel about the work item of the session. */
  renderPanel: (session: SessionDto) => ReactNode;
  /** `/work/:id/chat`: what to show first, before the session says what it is. */
  initialKind?: "chat";
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiResponseError && error.detail) return error.detail;
  return error instanceof Error ? error.message : fallback;
}

export function WorkView({
  sessionId,
  onUnauthorized,
  onDrop,
  renderPanel,
  initialKind,
}: WorkViewProps) {
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionDto | null>(null);
  const [usage, setUsage] = useState<UsageSessionResponse | null>(null);
  const [loadError, setLoadError] = useState("");
  const [picked, setPicked] = useState<Tab | undefined>(undefined);
  /** The owner shell is asked for only once its tab was opened, and then stays. */
  const [shellOpened, setShellOpened] = useState(false);
  /** True once the live terminal has printed output, so it stays visible read-only after exit. */
  const [terminalHasOutput, setTerminalHasOutput] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [note, setNote] = useState("");
  const [dropAsked, setDropAsked] = useState(false);
  const [cleanupShown, setCleanupShown] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const [publishShown, setPublishShown] = useState(false);
  /** What the last look at the clone found, so the button can say so. */
  const [publishState, setPublishState] = useState<PublishState>("unknown");
  /** Aborted once this view is left: a late answer changes nothing. */
  const view = useRef(new AbortController());

  const load = useCallback(() => {
    const { signal } = view.current;
    void fetchSession(sessionId, { signal }).then(
      (body) => {
        if (signal.aborted) return;
        setSession(body.session);
        setLoadError("");
      },
      (error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof UnauthorizedError) onUnauthorized();
        else setLoadError("Unable to load the session.");
      },
    );
    void fetchSessionUsage(sessionId, { signal }).then(
      (body) => {
        if (!signal.aborted) setUsage(body);
      },
      (error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof UnauthorizedError) onUnauthorized();
      },
    );
  }, [sessionId, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    view.current = controller;
    load();
    return () => controller.abort();
  }, [load]);

  const active = session !== null && isActiveSessionStatus(session.status);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(load, SESSION_POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  /** Runs one button's request; a failure is shown where `show` says. */
  const run = <T,>(
    request: Promise<T>,
    done: (value: T) => void,
    show: (message: string) => void,
    fallback: string,
  ): void => {
    const { signal } = view.current;
    setBusy(true);
    setActionError("");
    setCleanupError("");
    setNote("");
    // Not aborted with the view: what was sent runs to its end.
    void request.then(
      (value) => {
        if (signal.aborted) return;
        setBusy(false);
        done(value);
      },
      (error: unknown) => {
        if (error instanceof UnauthorizedError) {
          onUnauthorized();
          return;
        }
        if (signal.aborted) return;
        setBusy(false);
        show(messageOf(error, fallback));
      },
    );
  };

  const stop = (): void => {
    run(
      postStopSession(sessionId),
      (body) => setSession(body.session),
      setActionError,
      "the session could not be stopped",
    );
  };

  const drop = (key: string): void => {
    if (onDrop === undefined) return;
    setDropAsked(false);
    run(
      onDrop(key),
      () => setNote("Unpair sent. The session keeps running until you stop it."),
      setActionError,
      "the item could not be dropped",
    );
  };

  // What the session is decides the tabs; until it is known, the address does.
  const kind = session?.kind ?? initialKind ?? "terminal";
  const chat = kind === "chat";
  const tabs = chat ? CHAT_TABS : TERMINAL_TABS;
  const tab: Tab =
    picked !== undefined && tabs.some(({ id }) => id === picked) ? picked : tabs[0]!.id;
  const notChat = initialKind === "chat" && session !== null && session.kind !== "chat";

  const openTab = (next: Tab): void => {
    setPicked(next);
    if (next === "shell") setShellOpened(true);
  };

  const byHand = session !== null && session.mode !== "draft";

  return (
    <div className="work-view">
      <div className="card work-header">
        <h2>Session {sessionId}</h2>
        {session === null ? (
          loadError === "" ? (
            <p className="page-lead">Loading the session…</p>
          ) : (
            <p className="error-text" role="status">
              {loadError}
            </p>
          )
        ) : (
          <>
            <p className="work-key">{session.key}</p>
            <dl className="status-grid">
              <div className="status-item">
                <dt>State</dt>
                <dd data-status={session.status}>{SESSION_STATUS_LABELS[session.status]}</dd>
              </div>
              <div className="status-item">
                <dt>Mode</dt>
                <dd>{session.mode}</dd>
              </div>
              <div className="status-item">
                <dt>Provider</dt>
                <dd>{session.provider}</dd>
              </div>
              <div className="status-item">
                <dt>Runtime</dt>
                <dd data-testid="runtime">
                  <SessionRuntime session={session} />
                </dd>
              </div>
            </dl>
            {usage !== null ? (
              <p className="work-usage-line" data-testid="work-usage-line">
                Usage: {formatTokens(usage.summary.total_tokens)} tokens ·{" "}
                {formatCostUsd(usage.summary.cost_usd)}
                {usage.summary.unknown_count > 0
                  ? ` (plus ${usage.summary.unknown_count} ${usage.summary.unknown_count === 1 ? "message" : "messages"} with unknown price)`
                  : ""}
                {" — "}
                {usage.disclaimer}
              </p>
            ) : null}
            {byHand ? (
              <p className="work-notice">
                You write every post and the PR text. The agent never runs on its own.
              </p>
            ) : null}
            {active && session.unattended_since !== null ? (
              <p className="work-notice" role="status">
                Nobody has watched this session since{" "}
                {new Date(session.unattended_since).toLocaleTimeString()}. A {session.mode} session
                left unwatched is stopped.
              </p>
            ) : null}
            {session.own_banner === null ? null : (
              <p className="work-notice" role="alert">
                {session.own_banner}
              </p>
            )}
            <div className="work-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || !active}
                onClick={stop}
              >
                Stop session
              </button>
              {onDrop === undefined ? null : (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || dropAsked}
                  onClick={() => setDropAsked(true)}
                >
                  Drop it
                </button>
              )}
              <button
                type="button"
                className="btn-primary"
                aria-expanded={publishShown}
                data-publish-state={publishState}
                onClick={() => setPublishShown((value) => !value)}
              >
                Publish…
                {publishState === "ready"
                  ? " (ready)"
                  : publishState === "blocked"
                    ? " (blocked)"
                    : ""}
              </button>
              <button
                type="button"
                className="btn-secondary"
                aria-expanded={cleanupShown}
                onClick={() => setCleanupShown((value) => !value)}
              >
                Clean up…
              </button>
            </div>
            {dropAsked ? (
              <div className="work-actions" role="group" aria-label="Confirm drop">
                <p>Give up {session.key}? This sends unpair to the scout.</p>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy}
                  onClick={() => drop(session.key)}
                >
                  Confirm drop
                </button>
                <button type="button" className="btn-secondary" onClick={() => setDropAsked(false)}>
                  Keep it
                </button>
              </div>
            ) : null}
            {note === "" ? null : <p role="status">{note}</p>}
            {actionError === "" ? null : (
              <p className="error-text" role="alert">
                {actionError}
              </p>
            )}
          </>
        )}
      </div>
      {session !== null && publishShown ? (
        <PublishSheet
          key={session.id}
          sessionId={session.id}
          onUnauthorized={onUnauthorized}
          onState={setPublishState}
          onClose={() => setPublishShown(false)}
        />
      ) : null}
      {session !== null && cleanupShown ? (
        <CleanupConfirm
          key={session.id}
          itemKey={session.key}
          busy={busy}
          error={cleanupError}
          onCleanup={(body) => {
            run(
              postCleanup(session.id, body),
              () => navigate("/history"),
              setCleanupError,
              "clean up failed",
            );
          }}
        />
      ) : null}
      <div className="work-columns">
        {session === null ? null : renderPanel(session)}
        <div className="card work-terminals">
          {/* A terminal session has no chat to ask in: its requests for approval are here. */}
          {session === null || chat ? null : (
            <SessionApprovals
              key={sessionId}
              sessionId={sessionId}
              active={isActiveSessionStatus(session.status)}
              onUnauthorized={onUnauthorized}
            />
          )}
          {notChat ? (
            <p className="work-notice" role="status">
              This session is a terminal session, so it has no chat.
            </p>
          ) : null}
          <div
            className="work-tabs"
            role="tablist"
            aria-label={chat ? "Chat and terminal" : "Terminals"}
          >
            {tabs.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="tab"
                id={`work-tab-${id}`}
                aria-selected={tab === id}
                aria-controls={`work-panel-${id}`}
                className="work-tab"
                onClick={() => openTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {/* Both stay mounted: a hidden agent terminal or chat still counts as someone watching. */}
          {session === null ? null : chat ? (
            <div
              role="tabpanel"
              id="work-panel-chat"
              aria-labelledby="work-tab-chat"
              hidden={tab !== "chat"}
            >
              {/* Attaching is what starts a session that waits to be opened. */}
              <ChatView sessionId={sessionId} onStatus={load} onUnauthorized={onUnauthorized} />
            </div>
          ) : (
            <div
              role="tabpanel"
              id="work-panel-agent"
              aria-labelledby="work-tab-agent"
              hidden={tab !== "agent"}
            >
              {active || terminalHasOutput ? (
                /* Attaching is what starts a session that waits to be opened. */
                <TerminalView
                  sessionId={sessionId}
                  onStatus={load}
                  onOutput={() => setTerminalHasOutput(true)}
                  ended={!active}
                  endedDetail={active ? null : formatSessionEndDetail(session)}
                  endedFooter={
                    <p className="terminal-ended-note">
                      View archived transcripts in <Link to="/history">History</Link>, or use Clean
                      up above to archive this session&apos;s transcript.
                    </p>
                  }
                />
              ) : (
                <section
                  className="terminal terminal-ended-panel"
                  aria-label="Terminal"
                  data-ended="yes"
                >
                  <div className="terminal-bar">
                    <span className="terminal-status" role="status" data-status="ended">
                      Session ended
                    </span>
                    {formatSessionEndDetail(session) !== null ? (
                      <span className="terminal-role">{formatSessionEndDetail(session)}</span>
                    ) : null}
                  </div>
                  <div className="terminal-ended-body">
                    <p>This session is no longer active.</p>
                    <p className="terminal-ended-note">
                      View archived transcripts in <Link to="/history">History</Link>, or use Clean
                      up above to archive this session&apos;s transcript.
                    </p>
                  </div>
                </section>
              )}
            </div>
          )}
          <div
            role="tabpanel"
            id="work-panel-shell"
            aria-labelledby="work-tab-shell"
            hidden={tab !== "shell"}
          >
            {shellOpened ? (
              <OwnerShellTab sessionId={sessionId} onUnauthorized={onUnauthorized} />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
