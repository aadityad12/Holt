import type {
  ChatModelChoice,
  ChatModelsResponse,
  InboxItem,
  PickAvailability,
  PendingActionDto,
  ScoutSummaryResponse,
  SessionsResponse,
} from "@holt/shared";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import {
  ApiResponseError,
  checkActionText,
  fetchScoutItem,
  fetchSessions,
  postAction,
  postSession,
  UnauthorizedError,
} from "../api.js";
import {
  actionAllowed,
  activeSessionForKey,
  briefingSections,
  buildSubmitItemUrl,
  linkHost,
  canLaterOrSkip,
  canStartWork,
  canonicalItemKey,
  claimedSessionNote,
  collectPickGroups,
  splitTaken,
  githubIssueUrl,
  itemHeadline,
  itemRepo,
  itemStatus,
  laterButtonLabel,
  modeFromItem,
  modeSessionNote,
  pendingStateForKey,
  pickChatProvider,
  pickProvider,
  safeGithubRunUrl,
  scalarField,
  sessionWorkPath,
  snoozedUntilLabel,
  stringField,
  unavailableProviderNote,
  waitingForGithubLabel,
  workButtonLabel,
  type PickGroup,
  type PickGroupId,
} from "../pick-helpers.js";
import { OPENED, usePhone, useReturn } from "../phone.js";
import { refusedAvailability } from "../use-availability.js";
import { useMediaQuery } from "../use-media-query.js";
import { BackIcon } from "./icons.js";
import { ItemRow } from "./ItemRow.js";
import { LoadError } from "./LoadError.js";
import { ModelPicker } from "./ModelPicker.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { ScoutComposer } from "./ScoutComposer.js";
import { ScoutNotConnected } from "./ScoutNotConnected.js";
import { isIdle } from "./session-status.js";
import { needsOwner } from "./SessionRow.js";
import { SYNC_NOTES, SyncNotice } from "./SyncNotice.js";

/** Picks still to be decided on, or the ones that are being worked on. */
export type PickStage = "find" | "work";

export const STAGE_PATHS: Readonly<Record<PickStage, string>> = {
  find: "/picks",
  work: "/picks/work",
};

export interface PicksListProps {
  stage: PickStage;
  scout: ScoutSummaryResponse;
  pending: readonly PendingActionDto[];
  sessions: SessionsResponse | null;
  sessionsError?: boolean;
  /** Chat model catalog and default choice for pre-chat selection. */
  chatModels?: ChatModelsResponse | null;
  onChangeChatPreference?: (choice: ChatModelChoice) => void;
  /** What GitHub says of the issues, by canonical key. */
  availability?: ReadonlyMap<string, PickAvailability>;
  onRefreshPending?: () => Promise<void>;
  onRefreshScout?: () => Promise<void>;
  onRefreshSessions?: () => Promise<void>;
  onUnauthorized?: () => void;
  /** Overrides fetchScoutItem (tests). */
  loadItem?: (slug: string, signal: AbortSignal) => ReturnType<typeof fetchScoutItem>;
  onLater?: (key: string, signal: AbortSignal) => ReturnType<typeof postAction>;
  onSkip?: (key: string, signal: AbortSignal) => ReturnType<typeof postAction>;
  onStartWork?: (
    key: string,
    provider: string,
    signal: AbortSignal,
    kind?: "terminal" | "chat",
    options?: { task_kind?: string; skip_experiment?: boolean; start_anyway?: boolean },
  ) => ReturnType<typeof postSession>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldTag(item: InboxItem): { label?: string; why?: string } {
  const field = item["field"];
  if (!isPlainObject(field)) {
    return {};
  }
  const label = stringField(field, "label");
  const why = stringField(field, "why");
  return {
    ...(label !== undefined ? { label } : {}),
    ...(why !== undefined ? { why } : {}),
  };
}

function difficultyLabel(item: InboxItem): string | undefined {
  const briefing = isPlainObject(item["briefing"]) ? item["briefing"] : undefined;
  return (
    (briefing !== undefined
      ? (scalarField(briefing, "difficulty") ?? scalarField(briefing, "difficulty_label"))
      : undefined) ??
    scalarField(item, "difficulty") ??
    scalarField(item, "difficulty_label")
  );
}

function timeEstimate(item: InboxItem): string | undefined {
  const briefing = isPlainObject(item["briefing"]) ? item["briefing"] : undefined;
  return (
    (briefing !== undefined
      ? (scalarField(briefing, "time_estimate") ??
        scalarField(briefing, "estimate") ??
        scalarField(briefing, "time"))
      : undefined) ??
    scalarField(item, "time_estimate") ??
    scalarField(item, "estimate") ??
    scalarField(item, "time")
  );
}

/** From this width a pick is read beside the list; under it, in its own row, or on a phone on a
 * page of its own. */
const PANE_BESIDE = "(min-width: 1100px)";

/** Moves from the focused title to another pick, across groups, and selects it. */
function onPickKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const titles = Array.from(
    event.currentTarget
      .closest(".pick-column")
      ?.querySelectorAll<HTMLButtonElement>(".pick-item-open") ?? [],
  );
  const at = titles.indexOf(event.currentTarget);
  const to = {
    ArrowUp: Math.max(at - 1, 0),
    ArrowDown: Math.min(at + 1, titles.length - 1),
    Home: 0,
    End: titles.length - 1,
  }[event.key];
  if (to === undefined) return;
  // At either end too, so that the page does not scroll away from the list.
  event.preventDefault();
  const next = titles[to];
  if (next === undefined || next === event.currentTarget) return;
  next.focus({ preventScroll: true });
  next.click();
  next.closest(".pick-item")?.scrollIntoView?.({ block: "nearest" });
}

/** What names a pick in the list, and in the address when it is the one being read. */
function pickId(item: InboxItem): string {
  return item.slug !== "" ? item.slug.toLowerCase() : canonicalItemKey(item.key);
}

const NOTHING_KNOWN: ReadonlyMap<string, PickAvailability> = new Map();

function agoLabel(at: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60_000);
  return minutes < 1 ? "just now" : `${minutes} min ago`;
}

interface ExpandedState {
  loading: boolean;
  error: string | null;
  sections: ReturnType<typeof briefingSections>;
  item: InboxItem | null;
}

function PickCard({
  item,
  groupId,
  scout,
  pending,
  sessions,
  sessionsError,
  chatProviderName,
  availability,
  snoozeDays,
  enabledActions,
  onLater,
  onSkip,
  onStartWork,
  loadItem,
  onUnauthorized,
  onActionDone,
  beside,
}: {
  item: InboxItem;
  groupId: PickGroupId | "taken";
  scout: ScoutSummaryResponse;
  pending: readonly PendingActionDto[];
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  /** The provider the owner chose for new chats. */
  chatProviderName?: string | undefined;
  availability?: PickAvailability | undefined;
  snoozeDays: number;
  enabledActions: readonly string[] | undefined;
  onLater?: PicksListProps["onLater"];
  onSkip?: PicksListProps["onSkip"];
  onStartWork?: PicksListProps["onStartWork"];
  loadItem?: PicksListProps["loadItem"];
  onUnauthorized?: (() => void) | undefined;
  onActionDone: () => Promise<void>;
  /** Set when picks are read apart from the list; `pane` is null until it is there. */
  beside?:
    | {
        pane: HTMLElement | null;
        selected: boolean;
        onSelect: () => void;
        /** Set on a phone, where the pane covers the list. */
        onBack?: (() => void) | undefined;
      }
    | undefined;
}) {
  const navigate = useNavigate();
  const taskKindId = useId();
  const titleId = useId();
  const [opened, setOpened] = useState(false);
  const [expandedState, setExpandedState] = useState<ExpandedState | null>(null);
  const [skipConfirm, setSkipConfirm] = useState(false);
  const [taskKind, setTaskKind] = useState("");
  const [skipExperiment, setSkipExperiment] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The last start was refused because of this, and may be repeated all the same. */
  const [refused, setRefused] = useState<PickAvailability | null>(null);
  const [refusedKind, setRefusedKind] = useState<"terminal" | "chat" | null>(null);

  const selected = beside?.selected === true;
  useEffect(() => {
    // The body stays once opened, as in a row: an unsent draft is not dropped.
    if (selected) setOpened(true);
  }, [selected]);

  // On a phone one of the list and the pane is hidden, so the focus goes to the one that is seen.
  const covers = beside?.onBack !== undefined;
  const backRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef<HTMLButtonElement | null>(null);
  const wasReadRef = useRef(false);
  useEffect(() => {
    if (!covers) return;
    if (selected) backRef.current?.focus();
    else if (wasReadRef.current) openRef.current?.focus({ preventScroll: true });
    wasReadRef.current = selected;
  }, [covers, selected, opened]);

  const mountedRef = useRef(true);
  const activeControllersRef = useRef<Set<AbortController>>(new Set());
  const skipTriggerRef = useRef<HTMLButtonElement | null>(null);
  const skipCancelRef = useRef<HTMLButtonElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const wasSkipConfirmRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = activeControllersRef.current;
    return () => {
      mountedRef.current = false;
      for (const controller of controllers) {
        controller.abort();
      }
      controllers.clear();
    };
  }, []);

  useEffect(() => {
    if (skipConfirm) {
      skipCancelRef.current?.focus();
    } else if (wasSkipConfirmRef.current) {
      skipTriggerRef.current?.focus();
    }
    wasSkipConfirmRef.current = skipConfirm;
  }, [skipConfirm]);

  const status = itemStatus(item);
  const mode = modeFromItem(item);
  const headline = itemHeadline(item);
  const repo = itemRepo(item);
  const issueUrl = githubIssueUrl(item.key);
  const { label: fieldLabel, why: fieldWhy } = fieldTag(item);
  const difficulty = difficultyLabel(item);
  const estimate = timeEstimate(item);
  const snoozedUntil = stringField(item, "snoozed_until");
  const pendingState = pendingStateForKey(item.key, pending);
  const activeSession =
    sessions === null ? undefined : activeSessionForKey(item.key, item.slug, sessions.sessions);
  const provider =
    sessions === null || mode === undefined ? undefined : pickProvider(mode, sessions.providers);
  const chatProvider =
    sessions === null || mode === undefined
      ? undefined
      : pickChatProvider(mode, sessions.providers, chatProviderName);

  const buttonsLocked =
    pendingState?.kind === "running" ||
    busy ||
    (activeSession !== undefined && !isIdle(activeSession));
  const showLater = actionAllowed("later", enabledActions) && canLaterOrSkip(status);
  const showSkip = actionAllowed("skip", enabledActions) && canLaterOrSkip(status);
  const showWork = activeSession === undefined && canStartWork(status, mode, enabledActions);
  const taskKinds = sessions?.evaluation_task_kinds ?? [];
  const chosenTaskKind = taskKinds.includes(taskKind) ? taskKind : "";
  const matchingExperiment =
    chosenTaskKind === ""
      ? undefined
      : sessions?.running_experiments?.find((exp) => exp.task_kind === chosenTaskKind);
  const providerNote =
    mode !== undefined ? unavailableProviderNote(mode, sessions, sessionsError) : undefined;

  const submitUrl =
    status === "ready" && mode === "draft" && scout.submit_url !== undefined
      ? buildSubmitItemUrl(scout.submit_url, item.slug)
      : null;

  const modeNote = mode !== undefined ? modeSessionNote(mode) : undefined;
  const claimedNote = claimedSessionNote(status);

  useEffect(() => {
    if (!opened) {
      return undefined;
    }
    const controller = new AbortController();
    const runner = loadItem ?? ((slug, signal) => fetchScoutItem(slug, { signal }));
    setExpandedState({ loading: true, error: null, sections: [], item: null });
    runner(item.slug, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) {
          return;
        }
        const briefing = response.item["briefing"];
        setExpandedState({
          loading: false,
          error: null,
          sections: briefingSections(briefing),
          item: response.item,
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          onUnauthorized?.();
          return;
        }
        setExpandedState({
          loading: false,
          error: "Could not load briefing.",
          sections: [],
          item: null,
        });
      },
    );
    return () => {
      controller.abort();
    };
  }, [opened, item.slug, loadItem, onUnauthorized, attempt]);

  const runAction = useCallback(
    async (kind: "later" | "skip") => {
      const controller = new AbortController();
      activeControllersRef.current.add(controller);
      setBusy(true);
      setActionError(null);
      try {
        const runner =
          kind === "later"
            ? (onLater ?? ((key, signal) => postAction({ key, action: "later" }, { signal })))
            : (onSkip ?? ((key, signal) => postAction({ key, action: "skip" }, { signal })));
        const outcome = await runner(item.key, controller.signal);
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        if (!outcome.ok) {
          setActionError(outcome.error);
          return;
        }
        setSkipConfirm(false);
        await onActionDone();
      } catch (error: unknown) {
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          onUnauthorized?.();
          return;
        }
        if (error instanceof ApiResponseError) {
          setActionError(error.detail ?? error.message);
          return;
        }
        setActionError("Request failed.");
      } finally {
        activeControllersRef.current.delete(controller);
        if (!controller.signal.aborted && mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [item.key, onActionDone, onLater, onSkip, onUnauthorized],
  );

  const startWork = useCallback(
    async (kind: "terminal" | "chat", anyway = false) => {
      if (activeSession !== undefined) {
        navigate(sessionWorkPath(activeSession));
        return;
      }
      const chosen = kind === "chat" ? chatProvider : provider;
      if (chosen === undefined || mode === undefined) {
        return;
      }
      const controller = new AbortController();
      activeControllersRef.current.add(controller);
      setBusy(true);
      setActionError(null);
      try {
        const extra =
          chosenTaskKind === "" && !anyway
            ? undefined
            : {
                ...(chosenTaskKind === "" ? {} : { task_kind: chosenTaskKind }),
                ...(matchingExperiment !== undefined && skipExperiment
                  ? { skip_experiment: true }
                  : {}),
                ...(anyway ? { start_anyway: true } : {}),
              };
        const runner =
          onStartWork ??
          ((key, prov, signal, startKind, startExtra) =>
            postSession(
              startKind === "chat"
                ? { key, provider: prov, kind: "chat", ...startExtra }
                : {
                    key,
                    provider: prov,
                    ...(startExtra?.task_kind ? { task_kind: startExtra.task_kind } : {}),
                    ...(startExtra?.start_anyway === true ? { start_anyway: true } : {}),
                  },
              { signal },
            ));
        const outcome =
          kind === "chat"
            ? extra === undefined
              ? await runner(item.key, chosen.name, controller.signal, "chat")
              : await runner(item.key, chosen.name, controller.signal, "chat", extra)
            : extra === undefined
              ? await runner(item.key, chosen.name, controller.signal)
              : await runner(item.key, chosen.name, controller.signal, undefined, extra);
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        navigate(sessionWorkPath({ id: outcome.session.id, kind }));
      } catch (error: unknown) {
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          onUnauthorized?.();
          return;
        }
        const reason = refusedAvailability(error);
        if (reason !== undefined) {
          setRefused(reason);
          setRefusedKind(kind);
          return;
        }
        if (error instanceof ApiResponseError) {
          if (error.status === 409) {
            try {
              const latest = await fetchSessions({ signal: controller.signal });
              if (controller.signal.aborted || !mountedRef.current) {
                return;
              }
              const existing = activeSessionForKey(item.key, item.slug, latest.sessions);
              if (existing !== undefined) {
                navigate(sessionWorkPath(existing));
                return;
              }
            } catch {
              // Fall through and show the 409 error detail.
            }
          }
          setActionError(error.detail ?? error.message);
          return;
        }
        setActionError("Could not start session.");
      } finally {
        activeControllersRef.current.delete(controller);
        if (!controller.signal.aborted && mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [
      activeSession,
      chatProvider,
      chosenTaskKind,
      item.key,
      item.slug,
      matchingExperiment,
      mode,
      navigate,
      onStartWork,
      onUnauthorized,
      provider,
      skipExperiment,
    ],
  );

  const cancelSkipConfirm = useCallback(() => {
    setSkipConfirm(false);
  }, []);

  const failedRunUrl =
    pendingState?.kind === "failed" ? safeGithubRunUrl(pendingState.action.run_url) : null;

  // A refusal is newer than what the list was loaded with.
  const known = refused ?? availability;
  const taken = availability?.state === "taken" && refused === null;
  const doubt = known !== undefined && (known.state !== "free" || refused !== null);
  const startKind = chatProvider !== undefined ? "chat" : "terminal";
  const startAnyway = (
    <button
      type="button"
      className="btn-secondary"
      disabled={buttonsLocked || (chatProvider ?? provider) === undefined}
      onClick={() => void startWork(refusedKind ?? startKind, true)}
    >
      Start anyway
    </button>
  );

  const facts = [difficulty, estimate]
    .filter((fact) => fact !== undefined)
    .map((fact) => (
      <span key={fact} className="pick-fact">
        {fact}
      </span>
    ));
  const snoozed =
    (groupId === "snoozed" || status === "snoozed") && snoozedUntil !== undefined
      ? snoozedUntilLabel(snoozedUntil)
      : undefined;
  const meta: ReactNode[] = [];
  if (pendingState?.kind === "running") {
    meta.push(
      <span className="badge badge--pending">{waitingForGithubLabel(pendingState.action)}</span>,
    );
  }
  if (snoozed !== undefined) meta.push(snoozed);
  meta.push(...facts);
  if (fieldLabel !== undefined) meta.push(fieldLabel);
  if (issueUrl !== null) {
    meta.push(
      <a href={issueUrl} className="pick-issue" target="_blank" rel="noopener noreferrer nofollow">
        {item.key}
      </a>,
    );
  } else if (repo !== undefined) {
    meta.push(repo);
  }

  // Why the main button is missing or disabled: needed before the row is opened.
  const workNote =
    mode === undefined
      ? "This item has an unrecognized project mode, so Work and Submit are unavailable."
      : showWork
        ? providerNote
        : undefined;

  const notice = (
    <>
      {workNote !== undefined ? <p className="item-row-notice">{workNote}</p> : null}
      {doubt && (refused !== null || known.state !== "unknown") ? (
        <div
          className="item-row-notice pick-availability"
          data-state={known.state}
          role={refused !== null ? "alert" : undefined}
        >
          <p>
            {known.reason}{" "}
            {known.url === null ? null : (
              <a href={known.url} target="_blank" rel="noopener noreferrer nofollow">
                See it on GitHub
              </a>
            )}
          </p>
          {refused !== null && showWork ? startAnyway : null}
        </div>
      ) : null}
      {pendingState?.kind === "failed" ? (
        <div className="item-row-notice error-text" role="alert">
          <p>{pendingState.action.error ?? "The action failed."}</p>
          {failedRunUrl !== null ? (
            <a
              href={failedRunUrl}
              className="feed-link"
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              View run on GitHub
            </a>
          ) : null}
        </div>
      ) : null}
      {actionError !== null ? (
        <p className="item-row-notice error-text" role="alert">
          {actionError}
        </p>
      ) : null}
    </>
  );

  // A finished draft is there to be sent; anything else to be worked on.
  const submitFirst = beside !== undefined && submitUrl !== null;
  const mainClass = beside === undefined || submitFirst ? "btn-secondary" : "btn-primary";
  const mainAction =
    activeSession !== undefined ? (
      <Link to={sessionWorkPath(activeSession)} className={mainClass}>
        {activeSession.kind === "chat" ? "Open chat" : "Open work view"}
      </Link>
    ) : showWork && mode !== undefined && !taken && refused === null ? (
      <button
        type="button"
        className={mainClass}
        disabled={buttonsLocked || (chatProvider ?? provider) === undefined}
        onClick={() => void startWork(startKind)}
      >
        {busy ? "Checking the issue…" : workButtonLabel(mode)}
      </button>
    ) : null;

  const submitLink =
    submitUrl === null ? null : (
      <a
        href={submitUrl}
        className={submitFirst ? "btn-primary" : "btn-secondary"}
        target="_blank"
        rel="noopener noreferrer nofollow"
      >
        Submit on {linkHost(submitUrl)}
      </a>
    );

  const terminalAction =
    showWork && mode !== undefined && chatProvider !== undefined ? (
      <button
        type="button"
        className="btn-quiet"
        disabled={buttonsLocked || provider === undefined}
        onClick={() => void startWork("terminal")}
      >
        Open in terminal
      </button>
    ) : null;

  const metaLine = meta.map((part, index) => (
    <span key={index} className="meta-part">
      {part}
    </span>
  ));
  const firstAction = beside === undefined ? null : mainAction;
  const BriefingTitle = beside === undefined ? "h4" : "h3";

  const body = (
    <>
      {firstAction !== null ||
      submitUrl !== null ||
      showLater ||
      showSkip ||
      (terminalAction !== null && !covers) ||
      (taken && showWork) ? (
        <div className="pick-actions">
          {submitFirst ? submitLink : null}
          {firstAction}
          {taken && showWork ? startAnyway : null}
          {submitFirst ? null : submitLink}
          {showLater ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={buttonsLocked}
              onClick={() => void runAction("later")}
            >
              {laterButtonLabel(snoozeDays)}
            </button>
          ) : null}
          {showSkip ? (
            skipConfirm ? (
              <div
                className="pick-skip-confirm"
                role="group"
                aria-label="Confirm skip"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelSkipConfirm();
                  }
                }}
              >
                <p>Skip turns it down for good.</p>
                <div className="pick-skip-buttons">
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={buttonsLocked}
                    onClick={() => void runAction("skip")}
                  >
                    Skip
                  </button>
                  <button
                    ref={skipCancelRef}
                    type="button"
                    className="btn-secondary"
                    disabled={busy}
                    onClick={cancelSkipConfirm}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                ref={skipTriggerRef}
                type="button"
                className="btn-secondary"
                disabled={buttonsLocked}
                onClick={() => setSkipConfirm(true)}
              >
                Skip
              </button>
            )
          ) : null}
          {covers ? null : terminalAction}
        </div>
      ) : null}

      <div className="pick-notes">
        {known !== undefined && (known.state === "free" || known.state === "unknown") ? (
          <p className="pick-note pick-checked" data-state={known.state}>
            {known.state === "free"
              ? `Checked on GitHub ${agoLabel(known.checked_at)}. ${known.reason}`
              : `${known.reason} Holt checks again when you start.`}
          </p>
        ) : null}
        {modeNote !== undefined ? <p className="pick-note">{modeNote}</p> : null}
        {claimedNote !== undefined ? <p className="pick-note">{claimedNote}</p> : null}
        {fieldWhy !== undefined ? <p className="pick-note">{fieldWhy}</p> : null}
      </div>

      {showWork && mode !== undefined && chatProvider !== undefined && taskKinds.length > 0 ? (
        <div className="pick-task-kind">
          <label htmlFor={taskKindId}>Kind of task (optional)</label>
          <select
            id={taskKindId}
            value={chosenTaskKind}
            disabled={buttonsLocked}
            onChange={(event) => {
              setTaskKind(event.target.value);
              setSkipExperiment(false);
            }}
          >
            <option value="">Not set</option>
            {taskKinds.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
          {matchingExperiment !== undefined ? (
            <>
              <p className="pick-note">
                {skipExperiment
                  ? "Uses your usual model."
                  : `Holt picks the ${matchingExperiment.variable} for the experiment “${matchingExperiment.name}”.`}
              </p>
              <label className="pick-experiment-skip">
                <input
                  type="checkbox"
                  checked={skipExperiment}
                  disabled={buttonsLocked}
                  onChange={(event) => setSkipExperiment(event.target.checked)}
                />
                Leave this one out of the experiment
              </label>
            </>
          ) : null}
        </div>
      ) : null}

      <div className="pick-briefing">
        {expandedState?.loading === true ? (
          <p className="page-lead">Loading briefing…</p>
        ) : expandedState?.error !== null && expandedState?.error !== undefined ? (
          <LoadError
            message={expandedState.error}
            onRetry={() => setAttempt((value) => value + 1)}
          />
        ) : expandedState?.sections.length === 0 ? (
          <p className="page-lead">No briefing text for this item.</p>
        ) : (
          expandedState?.sections.map((section) => (
            <section key={section.title} className="pick-briefing-section">
              <BriefingTitle className="pick-briefing-title">{section.title}</BriefingTitle>
              <SafeMarkdown>{section.markdown}</SafeMarkdown>
            </section>
          ))
        )}
        {expandedState?.item !== null && expandedState?.item !== undefined ? (
          <ScoutComposer
            key={[
              expandedState.item.key,
              expandedState.item.status,
              typeof expandedState.item["draft_pr_body"] === "string"
                ? expandedState.item["draft_pr_body"]
                : "",
              typeof expandedState.item["draft_comment"] === "string"
                ? expandedState.item["draft_comment"]
                : "",
              typeof expandedState.item["draft_reply"] === "string"
                ? expandedState.item["draft_reply"]
                : "",
            ].join("\0")}
            item={expandedState.item}
            briefingShown={expandedState.sections.length > 0}
            login={scout.login}
            enabledActions={enabledActions}
            pending={pendingState?.kind === "running" || busy}
            onCheckText={(body, signal) =>
              checkActionText(body, {
                signal,
                ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
              })
            }
            onSend={async (body, signal) => {
              const outcome = await postAction(body, {
                signal,
                ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
              });
              if (outcome.ok) {
                await onActionDone();
              }
              return outcome;
            }}
            onStartWork={() => {
              void startWork(chatProvider !== undefined ? "chat" : "terminal");
            }}
          />
        ) : null}
      </div>
      {covers ? terminalAction : null}
    </>
  );

  if (beside === undefined) {
    return (
      <ItemRow
        title={headline}
        meta={metaLine}
        notice={notice}
        action={mainAction}
        onOpen={() => setOpened(true)}
      >
        {body}
      </ItemRow>
    );
  }

  // In the list, only what tells picks apart and what has changed; the pane says the rest.
  const flag: { kind: string; text: string } | undefined =
    pendingState?.kind === "failed"
      ? { kind: "error", text: "The last action failed" }
      : pendingState?.kind === "running"
        ? { kind: "warn", text: waitingForGithubLabel(pendingState.action) }
        : activeSession !== undefined
          ? needsOwner(activeSession)
            ? { kind: "warn", text: "The agent is waiting for you" }
            : isIdle(activeSession)
              ? { kind: "ok", text: "The agent is done for now" }
              : { kind: "ok", text: "The agent is on it" }
          : known !== undefined && (known.state === "taken" || known.state === "maybe")
            ? { kind: known.state === "taken" ? "error" : "warn", text: known.reason }
            : undefined;
  return (
    <article className="pick-item" data-selected={selected}>
      <h3 className="feed-card-title">
        <button
          ref={openRef}
          type="button"
          className="pick-item-open"
          aria-current={selected}
          onClick={beside.onSelect}
          // On a phone the pane covers the list, so there is nothing to step through.
          {...(beside.onBack === undefined
            ? { onKeyDown: onPickKeyDown, "aria-keyshortcuts": "ArrowUp ArrowDown Home End" }
            : {})}
        >
          {headline}
        </button>
      </h3>
      <p className="item-row-meta">
        {[snoozed, ...facts, item.key !== "" ? item.key : repo]
          .filter((part) => part !== undefined)
          .map((part, index) => (
            <span key={index} className="meta-part">
              {part}
            </span>
          ))}
      </p>
      {flag === undefined ? null : (
        <p className="pick-flag" data-kind={flag.kind}>
          {flag.text}
        </p>
      )}
      {opened && beside.pane !== null
        ? createPortal(
            <section className="pick-detail" aria-labelledby={titleId} hidden={!selected}>
              {covers ? (
                <div className="pick-back">
                  <button ref={backRef} type="button" onClick={beside.onBack}>
                    <BackIcon />
                    Picks
                  </button>
                </div>
              ) : null}
              <h2 id={titleId} className="pick-detail-title">
                {headline}
              </h2>
              <p className="item-row-meta">{metaLine}</p>
              {notice}
              {body}
            </section>,
            beside.pane,
          )
        : null}
    </article>
  );
}

export function PicksList({
  stage,
  scout,
  pending,
  sessions,
  sessionsError = false,
  chatModels = null,
  availability = NOTHING_KNOWN,
  onChangeChatPreference,
  onRefreshPending,
  onRefreshScout,
  onRefreshSessions,
  onUnauthorized,
  loadItem,
  onLater,
  onSkip,
  onStartWork,
}: PicksListProps) {
  const listId = useId();
  const navigate = useNavigate();
  const { hash } = useLocation();
  const phone = usePhone();
  const wide = useMediaQuery(PANE_BESIDE);
  const backToList = useReturn({ hash: "" });
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const hasData = scout.generated_at !== null;
  const known = sessions?.sessions;
  const stages = useMemo(() => {
    const all = collectPickGroups(scout.inbox);
    const inWork = (group: PickGroup, item: InboxItem): boolean =>
      group.id === "pairing" ||
      (known !== undefined && activeSessionForKey(item.key, item.slug, known) !== undefined);
    const only = (work: boolean) =>
      all
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => inWork(group, item) === work),
        }))
        .filter((group) => group.items.length > 0);
    return { find: only(false), work: only(true) };
  }, [scout.inbox, known]);
  const { groups, taken } = useMemo(
    () =>
      stage === "find" ? splitTaken(stages.find, availability) : { groups: stages.work, taken: [] },
    [stage, stages, availability],
  );
  const sections = [
    ...groups,
    ...(taken.length > 0
      ? [{ id: "taken" as const, label: "No longer available", items: taken }]
      : []),
  ];
  // The address names the pick that is read, so that coming back from its chat finds it again.
  // On a phone it is a page of its own, and the back gesture leads to the list.
  const ids = sections.flatMap((section) => section.items.map(pickId));
  const named = (id: string): boolean => id !== "" && hash === `#${encodeURIComponent(id)}`;
  const chosen = ids.find(named) ?? (phone ? undefined : ids[0]);
  // A pick that moved on since its address was kept is found on the other list.
  const other = stage === "find" ? "work" : "find";
  const moved =
    !ids.some(named) && stages[other].some(({ items }) => items.map(pickId).some(named));
  useEffect(() => {
    if (pane !== null) pane.scrollTop = 0;
  }, [pane, chosen]);
  const snoozeDays = scout.snooze_days ?? 3;
  const enabledActions = scout.enabled_actions;

  const afterAction = useCallback(async () => {
    await Promise.all([onRefreshPending?.(), onRefreshScout?.(), onRefreshSessions?.()]);
  }, [onRefreshPending, onRefreshScout, onRefreshSessions]);

  const firstChatProvider = chatModels?.providers[0];
  const defaultChatChoice: ChatModelChoice | null =
    firstChatProvider === undefined
      ? null
      : (chatModels?.last_choice ?? {
          provider: firstChatProvider.provider,
          model: firstChatProvider.default_model,
          effort: firstChatProvider.default_effort,
        });

  if (moved) return <Navigate replace to={`${STAGE_PATHS[other]}${hash}`} />;

  if (scout.not_connected !== undefined && sections.length === 0) {
    return <ScoutNotConnected {...scout.not_connected} />;
  }

  if (sections.length === 0) {
    let emptyTitle = stage === "find" ? "No picks right now" : "Nothing in the works";
    let emptyLead =
      stage === "find"
        ? "Issues that Scout finds for you show up here."
        : "A pick moves here once you start to work on it.";
    if (!hasData) {
      if (scout.sync.last_error !== null) {
        emptyTitle = "Scout sync failed";
        emptyLead = "Scout data is not available yet.";
      } else if (scout.sync.schema === "schema_too_new" || scout.sync.schema === "invalid") {
        emptyTitle = "Scout data unavailable";
        emptyLead = SYNC_NOTES[scout.sync.schema];
      } else {
        emptyTitle = "Scout not synced yet";
        emptyLead = "No scout data has been synced yet.";
      }
    }
    return (
      <div className="pick-list">
        <SyncNotice sync={scout.sync} hasData={hasData} />
        <div className="card">
          <h2>{emptyTitle}</h2>
          <p className="page-lead">{emptyLead}</p>
        </div>
      </div>
    );
  }

  const list = sections.map((group) => {
    const groupHeadingId = `${listId}-${group.id}`;
    return (
      <section key={group.id} className="feed-section" aria-labelledby={groupHeadingId}>
        <div className="feed-section-head">
          <h2 id={groupHeadingId} className="feed-section-title">
            {group.label}
          </h2>
          <span className="feed-section-count">{group.items.length}</span>
        </div>
        <div className="row-list">
          {group.items.map((item, index) => (
            <PickCard
              key={pickId(item) || `${group.id}-${index}`}
              item={item}
              groupId={group.id}
              availability={availability.get(canonicalItemKey(item.key || "-"))}
              scout={scout}
              pending={pending}
              sessions={sessions}
              sessionsError={sessionsError}
              chatProviderName={chatModels?.last_choice?.provider}
              snoozeDays={snoozeDays}
              enabledActions={enabledActions}
              {...(onUnauthorized !== undefined ? { onUnauthorized } : {})}
              {...(loadItem !== undefined ? { loadItem } : {})}
              {...(onLater !== undefined ? { onLater } : {})}
              {...(onSkip !== undefined ? { onSkip } : {})}
              {...(onStartWork !== undefined ? { onStartWork } : {})}
              onActionDone={afterAction}
              beside={
                wide || phone
                  ? {
                      pane,
                      selected: pickId(item) === chosen,
                      onSelect: () =>
                        navigate(
                          { hash: encodeURIComponent(pickId(item)) },
                          phone ? { state: OPENED } : { replace: true },
                        ),
                      onBack: phone ? backToList : undefined,
                    }
                  : undefined
              }
            />
          ))}
        </div>
      </section>
    );
  });

  return (
    <div className="pick-list">
      {scout.not_connected !== undefined ? (
        <ScoutNotConnected {...scout.not_connected} />
      ) : (
        <SyncNotice sync={scout.sync} hasData={hasData} />
      )}
      {chatModels !== null &&
      chatModels.providers.length > 0 &&
      defaultChatChoice !== null &&
      onChangeChatPreference !== undefined ? (
        <div className="picks-model-bar" role="group" aria-label="Default chat model">
          <span className="picks-model-bar-label">New chats use</span>
          <ModelPicker
            providers={chatModels.providers}
            choice={defaultChatChoice}
            placement="down"
            onSelect={onChangeChatPreference}
          />
        </div>
      ) : null}
      {wide || phone ? (
        <div className="pick-columns">
          <div className="pick-column">
            {wide && !phone && ids.length > 1 ? (
              <p className="pick-keys">
                <kbd>↑</kbd> <kbd>↓</kbd> <kbd>Home</kbd> <kbd>End</kbd> move between picks
              </p>
            ) : null}
            {list}
          </div>
          <div ref={setPane} className="pick-pane" hidden={chosen === undefined} />
        </div>
      ) : (
        list
      )}
    </div>
  );
}
