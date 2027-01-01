/**
 * The chat page of a pick: a slim header, the conversation with its composer, and
 * the briefing beside it (a sheet on a phone, closed until asked for). Publish is in
 * the header; the rest that acts on the session (stop, drop, clean up) and its usage
 * are in one menu. On a phone the header keeps its room for the title: Publish and the
 * briefing are in the menu too, which opens at the bottom, in reach of a thumb.
 * A chat in a repository (`workspace`) has the code and the issue beside the conversation.
 */
import {
  agentStateSchema,
  isActiveSessionStatus,
  SESSION_TITLE_LIMIT,
  type ChatModelsResponse,
  type ChatModelState,
  type InboxItem,
  type PullDto,
  type SessionDto,
  type UsageSessionResponse,
} from "@holt/shared";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import {
  ApiResponseError,
  fetchChatModels,
  fetchScoutItem,
  fetchSession,
  patchSessionTitle,
  postCleanup,
  postStopSession,
  UnauthorizedError,
} from "../api.js";
import { fetchSessionUsage } from "../api/usage.js";
import { ChangesPanel, useChanges } from "../changes/Changes.js";
import { githubIssueUrl, itemHeadline } from "../pick-helpers.js";
import { canGoOn, fileOf, handoffOf, startHandoff, type Handoff } from "../pulls/handoff.js";
import { pullPath } from "../pulls/use-pulls.js";
import { projectPagePath } from "../use-projects.js";
import { BenchBar } from "../scout/BenchBar.js";
import {
  keepIssue,
  keptIssue,
  parseLayout,
  shownPanes,
  togglePane,
  useKept,
  type BenchLayout,
  type Pane,
} from "../scout/layout.js";
import { CHATS_PATH } from "../scout/ScoutSubtabs.js";
import { shareStyle, Splitter } from "../scout/Splitter.js";
import { ChatView, type ChatLiveState, type InsertedDraft } from "./ChatView.js";
import { CleanupConfirm } from "./CleanupConfirm.js";
import { BackIcon, BriefingIcon, CrossIcon, MoreIcon, RailIcon } from "./icons.js";
import { PublishSheet } from "./PublishSheet.js";
import { RunningWorkHeader } from "./RunningWork.js";
import { OPENED, useBackCloses, usePhone } from "../phone.js";
import { useAvailability } from "../use-availability.js";
import type { ConnectionStatus } from "../terminal/connection.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { chatState, providerLabel, SessionRuntime } from "./session-status.js";
import { formatCostUsd, formatTokens } from "./usage-format.js";
import { WorkBriefing } from "./WorkBriefing.js";

const OwnerShellTab = lazy(() =>
  import("./OwnerShellTab.js").then((module) => ({ default: module.OwnerShellTab })),
);

const Bench = lazy(() => import("../scout/Bench.js"));

const SESSION_POLL_MS = 5000;
/** While the agent works, so that what it changed shows before it is done. */
const CHANGES_POLL_MS = 8000;
const PANES: readonly { id: Pane; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "code", label: "Code" },
  { id: "issue", label: "Issue" },
];
/** From this width the briefing has room beside the conversation, and starts open. */
const BRIEFING_BESIDE = "(min-width: 1100px)";

export interface ChatPageProps {
  sessionId: string;
  initialCatalog?: ChatModelsResponse | null | undefined;
  onUnauthorized: () => void;
  onDrop?: (key: string) => Promise<unknown>;
  onSessionsChanged?: () => Promise<void>;
  /** The chat as the lists show it, once they do. */
  listed?: SessionDto | undefined;
  onPullsChanged?: () => void;
  ownerShellEnabled?: boolean | undefined;
  /** The pull request the chat was begun for. */
  pull?: PullDto | undefined;
  /** Shows the code and the issue beside the conversation. `waiting`: only keeps their place,
   * until it is known whether the chat works in a repository. */
  workspace?: boolean | "waiting";
  /** Shows one of the three at a time, chosen from a bar at the bottom. */
  compact?: boolean;
  /** One of Scout's chats: the ways out of it lead to Scout's pages. */
  inScout?: boolean;
  /** The pull request to show there: the one above, or the one its pick led to. */
  relatedPull?: PullDto | undefined;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiResponseError && error.detail) return error.detail;
  return error instanceof Error ? error.message : fallback;
}

/**
 * Sizes the page to what is visible, so the composer stays above an on-screen
 * keyboard. `100dvh` does not shrink for it in every browser.
 */
function useVisibleHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return undefined;
    const root = document.documentElement.style;
    let lastHeight = "";
    let lastTop = "";
    const clear = () => {
      if (lastHeight !== "") {
        root.removeProperty("--chat-height");
        lastHeight = "";
      }
      if (lastTop !== "") {
        root.removeProperty("--chat-top");
        lastTop = "";
      }
    };
    const update = () => {
      // Pinch zoom shrinks the visual viewport too, and the page must not follow that.
      if (viewport.scale > 1.01) return clear();
      const nextHeight = `${viewport.height}px`;
      const nextTop = `${viewport.offsetTop}px`;
      if (nextHeight !== lastHeight) {
        root.setProperty("--chat-height", nextHeight);
        lastHeight = nextHeight;
      }
      if (nextTop !== lastTop) {
        root.setProperty("--chat-top", nextTop);
        lastTop = nextTop;
      }
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      clear();
    };
  }, []);
}

function useEscape(active: boolean, onEscape: () => void): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active]);
}

function Modal({
  title,
  size,
  onClose,
  children,
}: {
  title: string;
  size?: "publish" | "shell";
  onClose: () => void;
  children: ReactNode;
}) {
  const close = useRef<HTMLButtonElement | null>(null);
  useEffect(() => close.current?.focus(), []);
  // A terminal inside needs Escape for itself.
  useEscape(size !== "shell", onClose);
  useBackCloses(true, onClose);
  return (
    <div className="chat-modal-backdrop">
      <div
        className={size === undefined ? "chat-modal" : `chat-modal chat-modal--${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="chat-modal-top">
          <button
            ref={close}
            type="button"
            className="chat-icon-btn"
            aria-label={`Close ${title.toLowerCase()}`}
            onClick={onClose}
          >
            <CrossIcon />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type Sheet = "publish" | "cleanup" | "shell" | "rename";

export function ChatPage({
  sessionId,
  initialCatalog = null,
  onUnauthorized,
  onDrop,
  onSessionsChanged,
  listed,
  onPullsChanged,
  ownerShellEnabled: ownerShellProp,
  pull,
  workspace: workspaceProp = false,
  compact = false,
  inScout = false,
  relatedPull,
}: ChatPageProps) {
  const navigate = useNavigate();
  const { hash, state: navState } = useLocation();
  const workspace = workspaceProp !== false;
  const [session, setSession] = useState<SessionDto | null>(null);
  const [taskKinds, setTaskKinds] = useState<readonly string[]>([]);
  const [ownerShellFromSession, setOwnerShellFromSession] = useState<boolean | undefined>(
    undefined,
  );
  const [pickTitle, setPickTitle] = useState<string | null>(null);
  const [item, setItem] = useState<InboxItem | null>(null);
  const [usage, setUsage] = useState<UsageSessionResponse | null>(null);
  const [catalog, setCatalog] = useState<ChatModelsResponse | null>(initialCatalog);
  const [liveState, setLiveState] = useState<ChatLiveState>({
    agent: "starting",
    connection: "connecting",
  });
  const hasClone = session?.repo != null || session?.project?.repo != null;
  const changes = useChanges(sessionId, hasClone, session?.status, onUnauthorized, {
    deferUntilOpen: workspaceProp !== true,
  });
  // Before the session is known too, so that the conversation does not jump.
  const bench = workspace && (session === null || hasClone);
  const [kept, setKept] = useKept("holt:scout:bench", parseLayout);
  /** The issue or pull request the owner named for a chat that did not begin with one. */
  const [named, setNamed] = useState(() => keptIssue(sessionId));
  const [issueAsked, setIssueAsked] = useState(false);
  const review = session?.review ?? null;
  // Then only the question which issue it is about would stand there.
  const bare =
    session !== null &&
    session.key === null &&
    session.slug === null &&
    review === null &&
    named === null &&
    (relatedPull ?? pull) === undefined;
  const layout = { ...kept, panes: shownPanes(kept.panes, bare, issueAsked) };
  const setLayout = (next: BenchLayout) => {
    if (!bare) return setKept(next);
    setIssueAsked(next.panes.issue);
    setKept({ ...next, panes: { ...next.panes, issue: kept.panes.issue } });
  };
  const [askedFor] = useState(() =>
    (navState as { context?: unknown } | null)?.context === "pull" ? ("pull" as const) : null,
  );
  /** What a narrow screen shows. */
  const [pane, setPane] = useState<Pane>(() => (askedFor === null ? "chat" : "issue"));
  const narrow = bench && compact;
  // The code is only loaded once it is asked for.
  const [benchMounted, setBenchMounted] = useState(false);
  useEffect(() => {
    // Also when a wide window that showed it becomes narrow.
    if (pane !== "chat" || (bench && !compact)) setBenchMounted(true);
  }, [pane, bench, compact]);
  const [changesMounted, setChangesMounted] = useState(changes.open);
  useEffect(() => {
    if (changes.open) setChangesMounted(true);
  }, [changes.open]);
  // A link to the reply or to the changes shows them, also where their pane was hidden.
  useEffect(() => {
    if (!workspace) return;
    if (compact) {
      if (changes.open) setPane("code");
      return;
    }
    const code = layout.panes.code || changes.open;
    const issue = layout.panes.issue || askedFor !== null;
    if (code !== layout.panes.code || issue !== layout.panes.issue) {
      setLayout({ ...layout, panes: { ...layout.panes, code, issue } });
    }
    // Not when the owner hides one of them later.
  }, [workspace, changes.open, askedFor]);
  const working = liveState.agent === "working";
  const reloadChanges = useRef(changes.reload);
  reloadChanges.current = changes.reload;
  useEffect(() => {
    if (!workspace || !working) return undefined;
    return startVisibilityInterval(() => reloadChanges.current(), CHANGES_POLL_MS);
  }, [workspace, working]);
  const [quotedDraft, setQuotedDraft] = useState<InsertedDraft | null>(null);
  // It holds once: not again after a reload, or on coming back.
  useEffect(() => {
    const handoff = handoffOf((navState as { handoff?: unknown } | null)?.handoff);
    if (handoff === null) return;
    quote(handoff.message, handoff);
    navigate({ hash }, { replace: true, state: null });
  }, [navState, hash, navigate]);
  const [loadError, setLoadError] = useState("");
  const [briefingOpen, setBriefingOpen] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia(BRIEFING_BESIDE).matches,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [note, setNote] = useState("");
  const [dropAsked, setDropAsked] = useState(false);
  const [stopAsked, setStopAsked] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const [renameTitle, setRenameTitle] = useState("");
  const view = useRef(new AbortController());
  const menu = useRef<HTMLDivElement | null>(null);

  const phone = usePhone();
  useVisibleHeight();

  /** The newest answer shown, by when it was asked for: an older one that comes later is dropped. */
  const asked = useRef(0);
  const shownAnswer = useRef(0);
  const showSession = useCallback((next: SessionDto) => {
    shownAnswer.current = ++asked.current;
    setSession(next);
  }, []);
  const load = useCallback(() => {
    const { signal } = view.current;
    const turn = ++asked.current;
    const failed = (show: () => void) => (error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof UnauthorizedError) onUnauthorized();
      else if (turn > shownAnswer.current) show();
    };
    void fetchSession(sessionId, { signal }).then(
      (body) => {
        if (signal.aborted || turn < shownAnswer.current) return;
        shownAnswer.current = turn;
        setSession(body.session);
        setTaskKinds(body.evaluation_task_kinds ?? []);
        setOwnerShellFromSession(body.owner_shell_enabled);
        setLoadError("");
      },
      failed(() => setLoadError("Unable to load the session.")),
    );
  }, [sessionId, onUnauthorized]);

  const sawStatus = useRef(false);
  const onStatus = (status: ConnectionStatus): void => {
    const opening = !sawStatus.current && status === "connected";
    sawStatus.current = true;
    // Opening the page asked already, and the connection of an ended chat only closes again.
    if (opening || (status === "disconnected" && !active)) return;
    load();
  };

  // Usage lives inside the overflow menu; only fetch it when the menu opens.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const controller = new AbortController();
    void fetchSessionUsage(sessionId, { signal: controller.signal }).then(
      (body) => {
        if (!controller.signal.aborted) setUsage(body);
      },
      (error: unknown) => {
        if (!controller.signal.aborted && error instanceof UnauthorizedError) onUnauthorized();
      },
    );
    return () => controller.abort();
  }, [menuOpen, sessionId, onUnauthorized]);

  useEffect(() => {
    if (initialCatalog !== null) setCatalog(initialCatalog);
  }, [initialCatalog]);

  const hasInitialCatalog = initialCatalog !== null;
  useEffect(() => {
    const controller = new AbortController();
    view.current = controller;
    load();
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    if (hasInitialCatalog) return undefined;
    const controller = new AbortController();
    void fetchChatModels({ signal: controller.signal }).then(
      (body) => {
        if (!controller.signal.aborted) setCatalog(body);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [hasInitialCatalog]);

  const slug = session?.slug;
  useEffect(() => {
    if (slug == null) return undefined;
    const controller = new AbortController();
    void fetchScoutItem(slug, { signal: controller.signal }).then(
      (body) => {
        if (controller.signal.aborted) return;
        setPickTitle(itemHeadline(body.item));
        setItem(body.item);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [slug]);

  const availability = useAvailability(slug != null, slug ?? undefined);
  const issue = [...availability.values()][0];
  const active = session !== null && isActiveSessionStatus(session.status);
  // A paused chat may have ended to free its memory: Stop gives up what waits in it.
  const canStop = active || session?.paused != null;
  // A review is of changes that are there from the start.
  const rests =
    session === null || review !== null || !active || session.paused != null
      ? true
      : liveState.agent === "starting"
        ? null
        : !working;
  const work = session?.work ?? [];
  const hasWork = work.length > 0;
  const hadWork = useRef(false);
  useEffect(() => {
    if (hadWork.current !== hasWork) {
      hadWork.current = hasWork;
      void onSessionsChanged?.();
    }
  }, [hasWork, onSessionsChanged]);
  useEffect(() => {
    if (!active && !hasWork) return undefined;
    return startVisibilityInterval(load, SESSION_POLL_MS);
  }, [active, hasWork, load]);

  // The lists hear of a change here as soon as the chat does. Before the history arrives it says
  // `starting`, whatever the agent does.
  const agentNow = agentStateSchema.safeParse(liveState.agent).data;
  const behind =
    listed !== undefined &&
    liveState.connection === "connected" &&
    agentNow !== "starting" &&
    agentNow !== listed.agent_state;
  useEffect(() => {
    if (behind) void onSessionsChanged?.();
  }, [behind, agentNow, onSessionsChanged]);

  const closeMenu = (): void => {
    setMenuOpen(false);
    setDropAsked(false);
    setStopAsked(false);
  };
  useEscape(menuOpen, closeMenu);
  useBackCloses(menuOpen, closeMenu);
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (event: MouseEvent) => {
      if (!menu.current?.contains(event.target as Node)) closeMenu();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  // The Stop of an alert opens this page, and only the owner's press here stops the chat.
  useEffect(() => {
    if (hash !== "#stop" || !canStop) return;
    setMenuOpen(true);
    setStopAsked(true);
    navigate({ hash: "" }, { replace: true });
  }, [hash, canStop, navigate]);

  // Only the sheet over the conversation closes on Escape, not the panel beside it.
  useEscape(briefingOpen && !menuOpen && sheet === null, () => {
    if (!window.matchMedia?.(BRIEFING_BESIDE).matches) setBriefingOpen(false);
  });
  useBackCloses(narrow && pane !== "chat" && !menuOpen && sheet === null, () => setPane("chat"));
  useBackCloses(briefingOpen && !changes.open && !bench, () => setBriefingOpen(false));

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
        if (error instanceof UnauthorizedError) return onUnauthorized();
        if (signal.aborted) return;
        setBusy(false);
        show(messageOf(error, fallback));
      },
    );
  };

  // A terminal session has no chat: its own page has the terminal and its approvals.
  if (session !== null && session.kind !== "chat") {
    return <Navigate replace to={`/work/${encodeURIComponent(session.id)}${hash}`} />;
  }

  const ownerShell = ownerShellFromSession ?? ownerShellProp ?? false;
  const itemKey = session?.key ?? null;
  const issueUrl = itemKey === null ? null : githubIssueUrl(itemKey);
  const canUseOwnerShell = ownerShell && (itemKey !== null || session?.project != null);
  const canPublish =
    itemKey !== null ||
    pull?.state === "open" ||
    (session?.project?.repo != null && pull === undefined && review === null);
  const title = session?.title ?? pickTitle ?? itemKey ?? "Chat";
  const confirmFiles = cleanupError === "confirm deletion of the files in this chat's workspace";

  const { label: state, kind } =
    session !== null && (!active || session.paused != null)
      ? chatState(session)
      : liveState.connection === "reconnecting"
        ? { label: "Reconnecting", kind: "warn" }
        : liveState.connection !== "connected"
          ? { label: "Connecting", kind: "neutral" }
          : liveState.agent === "error"
            ? { label: "Error", kind: "error" }
            : chatState({
                status: agentNow === undefined ? "ended" : "running",
                agent_state: agentNow,
                end_reason: null,
              });
  const showWorkHeader = hasWork && ["ok", "ended", "neutral"].includes(kind);

  // Until the history arrives, the controls show what the session was started with.
  const provider = catalog?.providers.find((group) => group.provider === session?.provider);
  const initialModelState: ChatModelState | null =
    session === null || catalog === null || provider === undefined
      ? null
      : {
          active: {
            provider: provider.provider,
            model: session.model ?? provider.default_model,
            effort: session.effort ?? null,
          },
          pending: null,
          providers: catalog.providers,
        };

  const quote = (snippet: string, handoff?: Handoff) => {
    setQuotedDraft((prev) => ({
      id: (prev?.id ?? 0) + 1,
      text: snippet,
      file: handoff === undefined ? undefined : fileOf(handoff),
      level: handoff?.level,
    }));
    if (phone && changes.open && !bench) navigate(changes.to);
    if (narrow) setPane("chat");
    else if (bench && !layout.panes.chat) {
      setLayout({ ...layout, panes: { ...layout.panes, chat: true } });
    }
  };
  const beside = narrow
    ? benchMounted || pane !== "chat"
    : bench && (layout.panes.code || layout.panes.issue);
  const chatShown = narrow ? pane === "chat" : !bench || layout.panes.chat;
  const replied = (relatedPull ?? pull)?.state === "open" && (relatedPull ?? pull)?.turn === "you";

  const page = (
    <div className="chat-page">
      <header className="chat-header">
        {workspace && !compact ? null : (
          <Link
            to={inScout ? "/picks" : "/work"}
            className="chat-icon-btn"
            aria-label={inScout ? "Back to picks" : "Back to work"}
          >
            <BackIcon />
          </Link>
        )}
        <div className="chat-header-title">
          <h1 title={title}>{title}</h1>
          <p className="chat-header-sub">
            {itemKey === null ? null : issueUrl === null ? (
              <span className="chat-key">{itemKey}</span>
            ) : (
              <a
                href={issueUrl}
                className="chat-key"
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                {/* A narrow header cuts the owner short first, never the issue number. */}
                <span>{itemKey.slice(0, itemKey.indexOf("/") + 1)}</span>
                <span>{itemKey.slice(itemKey.indexOf("/") + 1)}</span>
              </a>
            )}
            {session?.parent_id == null ? null : (
              <Link to={`/work/${session.parent_id}/chat`} className="chat-key">
                <span>Helper of another chat</span>
              </Link>
            )}
            {itemKey !== null || session?.project == null ? null : (
              <Link to={projectPagePath(session.project.id)} className="chat-key">
                <span>{session.project.name}</span>
              </Link>
            )}
            {/* On a narrow screen it is one of the views. */}
            {pull === undefined || narrow ? null : (
              <Link to={pullPath(pull)} className="chat-key">
                <span>Pull request #{pull.number}</span>
              </Link>
            )}
            {session === null || session.mode === "draft" ? null : (
              <span className="chat-mode-tag">{session.mode}</span>
            )}
            {session?.separate_copy === true ? (
              <span className="chat-copy-label" title="Working in a separate copy">
                Working in a separate copy
              </span>
            ) : null}
            {session?.experiment == null ? null : (
              <span className="chat-mode-tag" title={session.experiment.experiment_name}>
                Arm {session.experiment.arm_slot === 0 ? "A" : "B"}
              </span>
            )}
            {showWorkHeader ? (
              <RunningWorkHeader work={work} />
            ) : (
              <span className="chat-state" data-kind={kind} role="status">
                <span className="chat-state-dot" aria-hidden="true" />
                {state}
              </span>
            )}
          </p>
        </div>
        {narrow && inScout ? (
          <Link to={CHATS_PATH} className="chat-icon-btn" aria-label="Other chats">
            <RailIcon />
          </Link>
        ) : null}
        {bench && !narrow ? (
          <div className="bench-panes" role="group" aria-label="Shown panes">
            {PANES.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={layout.panes[id]}
                onClick={() => setLayout({ ...layout, panes: togglePane(layout.panes, id) })}
              >
                {id === "issue" && review !== null ? "Pull request" : label}
              </button>
            ))}
          </div>
        ) : null}
        {itemKey === null || phone || bench ? null : (
          <button
            type="button"
            className="chat-icon-btn"
            aria-label="Briefing"
            title="Briefing"
            aria-expanded={briefingOpen && !changes.open}
            aria-controls="chat-briefing"
            disabled={session === null}
            onClick={() => {
              if (changes.open) {
                navigate(changes.to);
                setBriefingOpen(true);
              } else setBriefingOpen((open) => !open);
            }}
          >
            <BriefingIcon />
          </button>
        )}
        {hasClone && !bench ? (
          <Link
            className="changes-toggle"
            to={changes.to}
            replace={!phone}
            {...(phone && !changes.open ? { state: OPENED } : {})}
            aria-expanded={changes.open}
          >
            Changes{changes.files === null ? "" : ` (${changes.files.length})`}
          </Link>
        ) : null}
        {!canPublish || phone ? null : (
          <button
            type="button"
            className="btn-secondary chat-publish"
            disabled={session === null}
            onClick={() => setSheet("publish")}
          >
            Publish…
          </button>
        )}
        <div className="chat-menu" ref={menu}>
          <button
            type="button"
            className="chat-icon-btn"
            aria-label="Session menu"
            title="Session menu"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => (menuOpen ? closeMenu() : setMenuOpen(true))}
          >
            <MoreIcon />
          </button>
          {menuOpen && session !== null && phone ? (
            <div className="chat-menu-backdrop" aria-hidden="true" onClick={closeMenu} />
          ) : null}
          {menuOpen && session !== null ? (
            <div className="chat-menu-popover">
              {phone ? <p className="chat-menu-title">{title}</p> : null}
              <div role="menu" aria-label="Session actions">
                {phone && canPublish ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    onClick={() => {
                      closeMenu();
                      setSheet("publish");
                    }}
                  >
                    Publish…
                  </button>
                ) : null}
                {phone && itemKey !== null && !bench ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    onClick={() => {
                      closeMenu();
                      setBriefingOpen(true);
                    }}
                  >
                    Briefing
                  </button>
                ) : null}
                {phone && session.project != null ? (
                  <Link
                    role="menuitem"
                    className="chat-menu-item"
                    to={`${inScout ? "/picks/new" : "/new"}?project=${session.project.id}`}
                  >
                    New chat in this project
                  </Link>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className="chat-menu-item"
                  disabled={busy || !canStop}
                  onClick={() => {
                    if (hasWork) {
                      setDropAsked(false);
                      setStopAsked(true);
                      return;
                    }
                    closeMenu();
                    run(
                      postStopSession(sessionId),
                      (body) => {
                        showSession(body.session);
                        void onSessionsChanged?.();
                      },
                      setActionError,
                      "the session could not be stopped",
                    );
                  }}
                >
                  Stop session
                </button>
                {itemKey === null ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    onClick={() => {
                      setCleanupError("");
                      setRenameTitle(title);
                      closeMenu();
                      setSheet("rename");
                    }}
                  >
                    Rename…
                  </button>
                ) : null}
                {itemKey === null || onDrop === undefined || dropAsked ? null : (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    disabled={busy}
                    onClick={() => setDropAsked(true)}
                  >
                    Drop it
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="chat-menu-item"
                  onClick={() => {
                    closeMenu();
                    setCleanupError("");
                    setSheet("cleanup");
                  }}
                >
                  {itemKey === null ? "Archive…" : "Clean up…"}
                </button>
                {canUseOwnerShell ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    onClick={() => {
                      closeMenu();
                      setSheet("shell");
                    }}
                  >
                    Owner shell
                  </button>
                ) : null}
              </div>
              {stopAsked && canStop ? (
                <div className="chat-menu-confirm" role="group" aria-label="Confirm stop session">
                  <p>
                    {work.length === 0
                      ? "Stop this chat? The agent ends what it is doing."
                      : work.length === 1
                        ? "Stopping this chat also ends the running command."
                        : `Stopping this chat also ends the ${work.length} running commands.`}
                  </p>
                  <div className="chat-menu-confirm-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => {
                        closeMenu();
                        run(
                          postStopSession(sessionId),
                          (body) => {
                            showSession(body.session);
                            void onSessionsChanged?.();
                          },
                          setActionError,
                          "the session could not be stopped",
                        );
                      }}
                    >
                      Confirm stop
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setStopAsked(false)}
                    >
                      Keep running
                    </button>
                  </div>
                </div>
              ) : null}
              {itemKey !== null && onDrop !== undefined && dropAsked ? (
                <div className="chat-menu-confirm" role="group" aria-label="Confirm drop">
                  <p>Give up {session.key}? This sends unpair to the scout.</p>
                  <div className="chat-menu-confirm-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => {
                        closeMenu();
                        run(
                          onDrop(itemKey),
                          () =>
                            setNote("Unpair sent. The session keeps running until you stop it."),
                          setActionError,
                          "the item could not be dropped",
                        );
                      }}
                    >
                      Confirm drop
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setDropAsked(false)}
                    >
                      Keep it
                    </button>
                  </div>
                </div>
              ) : null}
              <dl className="chat-menu-meta">
                <dt>Session</dt>
                <dd>{session.id}</dd>
                <dt>Runtime</dt>
                <dd data-testid="runtime">
                  <SessionRuntime session={session} />
                </dd>
                {session.project == null ? null : (
                  <>
                    <dt>Project</dt>
                    <dd>
                      <Link to={projectPagePath(session.project.id)}>{session.project.name}</Link>
                    </dd>
                  </>
                )}
                {session.experiment == null ? null : (
                  <>
                    <dt>Experiment</dt>
                    <dd data-testid="session-experiment">
                      {session.experiment.experiment_name} · Arm{" "}
                      {session.experiment.arm_slot === 0 ? "A" : "B"} (
                      {providerLabel(session.experiment.provider)}
                      {session.experiment.model === null ? "" : ` / ${session.experiment.model}`})
                      {session.experiment.setting_changed ? " · excluded (settings changed)" : ""}
                    </dd>
                  </>
                )}
                {usage === null ? null : (
                  <>
                    <dt>Usage</dt>
                    <dd data-testid="work-usage-line">
                      {formatTokens(usage.summary.total_tokens)} tokens ·{" "}
                      {formatCostUsd(usage.summary.cost_usd)}
                      {usage.summary.unknown_count > 0
                        ? ` (plus ${String(usage.summary.unknown_count)} ${usage.summary.unknown_count === 1 ? "message" : "messages"} with unknown price)`
                        : ""}
                    </dd>
                  </>
                )}
              </dl>
              {usage === null ? null : <p className="chat-menu-disclaimer">{usage.disclaimer}</p>}
            </div>
          ) : null}
        </div>
      </header>

      {loadError === "" ? null : (
        <div className="chat-banner chat-banner--error">
          <span role="alert">{loadError}</span>
          <button type="button" className="btn-secondary" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {session?.own_banner == null ? null : (
        <p className="chat-banner chat-banner--error" role="alert">
          {session.own_banner}
        </p>
      )}
      {issue?.state === "taken" || issue?.state === "maybe" ? (
        <p className="chat-banner chat-banner--warn" role="status">
          <span>
            {issue.reason}{" "}
            {issue.url === null ? null : (
              <a href={issue.url} target="_blank" rel="noopener noreferrer nofollow">
                See it on GitHub
              </a>
            )}
          </span>
        </p>
      ) : null}
      {note === "" ? null : (
        <div className="chat-banner chat-banner--info" role="status">
          <span>{note}</span>
          <button
            type="button"
            className="chat-icon-btn"
            aria-label="Dismiss notice"
            onClick={() => setNote("")}
          >
            <CrossIcon />
          </button>
        </div>
      )}
      {actionError === "" ? null : (
        <div className="chat-banner chat-banner--error" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="chat-icon-btn"
            aria-label="Dismiss error"
            onClick={() => setActionError("")}
          >
            <CrossIcon />
          </button>
        </div>
      )}

      <div
        className={beside ? "chat-body chat-body--bench" : "chat-body"}
        data-split={
          beside && chatShown && !narrow ? (layout.panes.code ? "code" : "issue") : undefined
        }
        style={beside && chatShown && !narrow ? shareStyle(layout.chatShare) : undefined}
      >
        {/* Attaching is what starts a session that waits to be opened. */}
        <div className="chat-pane" hidden={!chatShown}>
          <ChatView
            sessionId={sessionId}
            initialModelState={initialModelState}
            session={session}
            insertDraft={quotedDraft}
            onWorkStopped={(next) => {
              showSession(next);
              void onSessionsChanged?.();
            }}
            notice={
              session === null || session.mode === "draft"
                ? undefined
                : "You write every post and the PR text."
            }
            onContinued={() => {
              load();
              void onSessionsChanged?.();
            }}
            onStatus={onStatus}
            onLiveState={setLiveState}
            onTurnFinished={() => {
              changes.reload();
              load();
            }}
            onUnauthorized={onUnauthorized}
          />
        </div>
        {beside && chatShown && !narrow ? (
          <Splitter
            label="Width of the chat"
            across
            share={layout.chatShare}
            onShare={(chatShare) => setLayout({ ...layout, chatShare })}
          />
        ) : null}
        {!beside ? null : session === null || workspaceProp === "waiting" ? (
          <div className="bench-side" />
        ) : (
          <Suspense fallback={<div className="bench-side" />}>
            <Bench
              session={session}
              item={item}
              pull={relatedPull ?? pull}
              first={askedFor}
              named={named}
              bare={bare}
              changes={changes}
              working={working}
              rests={rests}
              layout={layout}
              {...(narrow ? { view: pane, onView: setPane } : {})}
              onLayout={setLayout}
              onNamed={(key) => {
                keepIssue(sessionId, key);
                setNamed(key);
                setKept({ ...kept, panes: { ...layout.panes, issue: true } });
              }}
              onQuote={quote}
              onHandoff={(about, handoff) =>
                // A review leaves the code as it is: the work goes to a chat that can publish it.
                canGoOn(session) && (review === null || handoff.level !== "full")
                  ? quote(handoff.message, handoff)
                  : startHandoff(about, handoff, navigate)
              }
              onPullsChanged={onPullsChanged}
              onUnauthorized={onUnauthorized}
            />
          </Suspense>
        )}
        {session !== null && session.slug !== null && briefingOpen && !changes.open && !bench ? (
          <>
            <div
              className="chat-briefing-backdrop"
              aria-hidden="true"
              onClick={() => setBriefingOpen(false)}
            />
            <div id="chat-briefing" className="chat-briefing">
              <WorkBriefing
                slug={session.slug}
                mode={session.mode}
                embedded
                onClose={() => setBriefingOpen(false)}
                onUnauthorized={onUnauthorized}
              />
            </div>
          </>
        ) : null}
      </div>

      {workspace && compact ? (
        <BenchBar
          view={pane}
          // Before it is known whose chat it is, the bar only keeps its place.
          empty={workspaceProp === "waiting"}
          changed={changes.files?.length ?? 0}
          asks={kind === "warn" && liveState.agent === "waiting"}
          replied={replied}
          review={review !== null}
          onView={setPane}
        />
      ) : null}

      {canPublish && session !== null && sheet === "publish" ? (
        <Modal title="Publish" size="publish" onClose={() => setSheet(null)}>
          <PublishSheet
            key={session.id}
            sessionId={session.id}
            onUnauthorized={onUnauthorized}
            onClose={() => setSheet(null)}
            {...(onPullsChanged === undefined ? {} : { onPublished: onPullsChanged })}
          />
        </Modal>
      ) : null}
      {session !== null && sheet === "cleanup" ? (
        <Modal
          title={itemKey === null ? "Archive chat" : "Clean up"}
          onClose={() => setSheet(null)}
        >
          {itemKey === null ? (
            <div className="card">
              <h2>Archive chat</h2>
              <p>
                The transcript will be available in History.
                {session.project == null
                  ? null
                  : session.separate_copy === true
                    ? " Its separate copy is deleted, unless it holds work that is not on GitHub."
                    : " The project's folder is left as it is."}
              </p>
              {cleanupError === "" ? null : (
                <p role="alert" className="error-text">
                  {confirmFiles
                    ? session.project == null
                      ? "This workspace contains files. Archiving will permanently delete them."
                      : "This chat has attached files. Archiving will permanently delete them."
                    : cleanupError}
                </p>
              )}
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => {
                  run(
                    postCleanup(
                      session.id,
                      confirmFiles ? { deleteFiles: true } : { stopFirst: true },
                    ),
                    () => {
                      void onSessionsChanged?.();
                      navigate("/history");
                    },
                    (error) => {
                      setCleanupError(error);
                      load();
                    },
                    "the chat could not be archived",
                  );
                }}
              >
                {confirmFiles
                  ? "Delete files and archive"
                  : active
                    ? "Stop and archive"
                    : "Archive"}
              </button>
            </div>
          ) : (
            <CleanupConfirm
              key={session.id}
              itemKey={itemKey}
              separateCopy={session.separate_copy === true}
              taskKinds={taskKinds}
              initialTaskKind={session.task_kind ?? ""}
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
          )}
        </Modal>
      ) : null}
      {session !== null && itemKey === null && sheet === "rename" ? (
        <Modal title="Rename chat" onClose={() => setSheet(null)}>
          <form
            className="card chat-rename"
            onSubmit={(event) => {
              event.preventDefault();
              run(
                patchSessionTitle(session.id, renameTitle),
                ({ session: renamed }) => {
                  showSession(renamed);
                  setSheet(null);
                  void onSessionsChanged?.();
                },
                setCleanupError,
                "the title could not be saved",
              );
            }}
          >
            <h2>Rename chat</h2>
            <label htmlFor="chat-title">Title</label>
            <input
              id="chat-title"
              value={renameTitle}
              maxLength={SESSION_TITLE_LIMIT}
              onChange={(event) => setRenameTitle(event.target.value)}
            />
            {cleanupError === "" ? null : (
              <p className="error-text" role="alert">
                {cleanupError}
              </p>
            )}
            <button
              className="btn-primary"
              type="submit"
              disabled={busy || renameTitle.trim() === ""}
            >
              Save
            </button>
          </form>
        </Modal>
      ) : null}
      {session !== null && canUseOwnerShell && sheet === "shell" ? (
        <Modal title="Owner shell" size="shell" onClose={() => setSheet(null)}>
          <Suspense
            fallback={
              <div className="card">
                <p className="page-lead" role="status">
                  Loading owner shell…
                </p>
              </div>
            }
          >
            <OwnerShellTab sessionId={session.id} onUnauthorized={onUnauthorized} />
          </Suspense>
        </Modal>
      ) : null}
    </div>
  );
  return (
    <div className={changes.open && !bench ? "changes-layout changes-open" : "changes-layout"}>
      {page}
      {changesMounted && !bench ? (
        <div hidden={!changes.open} style={changes.open ? { display: "contents" } : undefined}>
          <ChangesPanel
            id={sessionId}
            changes={changes}
            visible={changes.open}
            onQuote={quote}
            onUnauthorized={onUnauthorized}
          />
        </div>
      ) : null}
    </div>
  );
}
