import type {
  ChatModelChoice,
  ChatModelsResponse,
  InboxItem,
  PendingActionDto,
  ScoutSummaryResponse,
  SessionsResponse,
} from "@holt/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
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
  canLaterOrSkip,
  canStartWork,
  canonicalItemKey,
  claimedSessionNote,
  collectPickGroups,
  githubIssueUrl,
  itemHeadline,
  itemRepo,
  itemStatus,
  laterButtonLabel,
  modeBadgeLabel,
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
  type PickGroupId,
} from "../pick-helpers.js";
import { ModelPicker } from "./ModelPicker.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { ScoutComposer } from "./ScoutComposer.js";
import { SYNC_NOTES, SyncNotice } from "./SyncNotice.js";

export interface PicksListProps {
  scout: ScoutSummaryResponse;
  pending: readonly PendingActionDto[];
  sessions: SessionsResponse | null;
  sessionsError?: boolean;
  /** Chat model catalog and default choice for pre-chat selection. */
  chatModels?: ChatModelsResponse | null;
  onChangeChatPreference?: (choice: ChatModelChoice) => void;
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
    options?: { task_kind?: string; skip_experiment?: boolean },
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
  snoozeDays,
  enabledActions,
  onLater,
  onSkip,
  onStartWork,
  loadItem,
  onUnauthorized,
  onActionDone,
}: {
  item: InboxItem;
  groupId: PickGroupId;
  scout: ScoutSummaryResponse;
  pending: readonly PendingActionDto[];
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  /** The provider the owner chose for new chats. */
  chatProviderName?: string | undefined;
  snoozeDays: number;
  enabledActions: readonly string[] | undefined;
  onLater?: PicksListProps["onLater"];
  onSkip?: PicksListProps["onSkip"];
  onStartWork?: PicksListProps["onStartWork"];
  loadItem?: PicksListProps["loadItem"];
  onUnauthorized?: (() => void) | undefined;
  onActionDone: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const titleId = useId();
  const detailsId = useId();
  const taskKindId = useId();
  const [expanded, setExpanded] = useState(false);
  const [expandedState, setExpandedState] = useState<ExpandedState | null>(null);
  const [skipConfirm, setSkipConfirm] = useState(false);
  const [taskKind, setTaskKind] = useState("");
  const [skipExperiment, setSkipExperiment] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeControllersRef = useRef<Set<AbortController>>(new Set());
  const skipTriggerRef = useRef<HTMLButtonElement | null>(null);
  const skipCancelRef = useRef<HTMLButtonElement | null>(null);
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

  const buttonsLocked = pendingState?.kind === "running" || busy || activeSession !== undefined;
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
    if (!expanded) {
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
  }, [expanded, item.slug, loadItem, onUnauthorized]);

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
    async (kind: "terminal" | "chat") => {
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
          chosenTaskKind === ""
            ? undefined
            : {
                task_kind: chosenTaskKind,
                ...(matchingExperiment !== undefined && skipExperiment
                  ? { skip_experiment: true }
                  : {}),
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

  return (
    <article className="card feed-card pick-card">
      <div className="feed-card-header">
        <div className="pick-card-heading">
          <h3 id={titleId} className="feed-card-title">
            {headline}
          </h3>
          {issueUrl !== null ? (
            <a
              href={issueUrl}
              className="feed-meta pick-issue"
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              {item.key}
            </a>
          ) : repo !== undefined ? (
            <span className="feed-meta">{repo}</span>
          ) : null}
          {fieldLabel !== undefined ? (
            <p className="pick-field-tag">
              <span className="badge">{fieldLabel}</span>
              {fieldWhy !== undefined ? <span className="pick-field-why">{fieldWhy}</span> : null}
            </p>
          ) : null}
        </div>
        <div className="feed-badges">
          {mode !== undefined ? <span className="badge">{modeBadgeLabel(mode)}</span> : null}
          {difficulty !== undefined ? <span className="badge">{difficulty}</span> : null}
          {estimate !== undefined ? <span className="badge">{estimate}</span> : null}
          {status !== "" && status !== groupId ? <span className="badge">{status}</span> : null}
          {(groupId === "snoozed" || status === "snoozed") && snoozedUntil !== undefined ? (
            <span className="badge">{snoozedUntilLabel(snoozedUntil)}</span>
          ) : null}
          {pendingState?.kind === "running" ? (
            <span className="badge badge--pending">
              {waitingForGithubLabel(pendingState.action)}
            </span>
          ) : null}
        </div>
      </div>

      {pendingState?.kind === "failed" ? (
        <div className="pick-action-error" role="alert">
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

      {mode === undefined ? (
        <p className="pick-note">
          This item has an unrecognized project mode, so Work and Submit are unavailable.
        </p>
      ) : null}
      {modeNote !== undefined ? <p className="pick-note">{modeNote}</p> : null}
      {claimedNote !== undefined ? <p className="pick-note">{claimedNote}</p> : null}
      {showWork && providerNote !== undefined ? <p className="pick-note">{providerNote}</p> : null}

      <button
        type="button"
        className="pick-expand"
        aria-expanded={expanded}
        aria-controls={detailsId}
        aria-describedby={titleId}
        onClick={() => {
          setExpanded((value) => !value);
          setSkipConfirm(false);
        }}
      >
        {expanded ? "Hide briefing" : "Show briefing"}
      </button>

      {expanded ? (
        <div id={detailsId} className="pick-briefing">
          {expandedState?.loading === true ? (
            <p className="page-lead">Loading briefing…</p>
          ) : expandedState?.error !== null && expandedState?.error !== undefined ? (
            <p className="error-text">{expandedState.error}</p>
          ) : expandedState?.sections.length === 0 ? (
            <p className="page-lead">No briefing text for this item.</p>
          ) : (
            expandedState?.sections.map((section) => (
              <section key={section.title} className="pick-briefing-section">
                <h4 className="pick-briefing-title">{section.title}</h4>
                <SafeMarkdown>{section.markdown}</SafeMarkdown>
              </section>
            ))
          )}
          {expandedState?.item !== null && expandedState?.item !== undefined ? (
            <ScoutComposer
              item={expandedState.item}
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
      ) : null}

      {actionError !== null ? (
        <p className="error-text" role="alert">
          {actionError}
        </p>
      ) : null}

      {showWork && mode !== undefined && chatProvider !== undefined && taskKinds.length > 0 ? (
        <div className="pick-task-kind">
          <label className="pick-task-kind-label" htmlFor={taskKindId}>
            Task kind
          </label>
          <select
            id={taskKindId}
            className="pick-task-kind-select"
            value={chosenTaskKind}
            disabled={buttonsLocked}
            onChange={(event) => {
              setTaskKind(event.target.value);
              setSkipExperiment(false);
            }}
          >
            <option value="">Optional</option>
            {taskKinds.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
          {matchingExperiment !== undefined ? (
            <label className="pick-experiment-skip">
              <input
                type="checkbox"
                checked={skipExperiment}
                disabled={buttonsLocked}
                onChange={(event) => setSkipExperiment(event.target.checked)}
              />
              <span>Skip A/B ({matchingExperiment.name})</span>
            </label>
          ) : null}
        </div>
      ) : null}

      <div className="feed-actions pick-actions">
        {activeSession !== undefined ? (
          <Link to={sessionWorkPath(activeSession)} className="btn-primary">
            {activeSession.kind === "chat" ? "Open chat" : "Open work view"}
          </Link>
        ) : null}
        {showWork && mode !== undefined ? (
          <button
            type="button"
            className="btn-primary"
            disabled={buttonsLocked || (chatProvider ?? provider) === undefined}
            onClick={() => void startWork(chatProvider !== undefined ? "chat" : "terminal")}
          >
            {workButtonLabel(mode)}
          </button>
        ) : null}
        {submitUrl !== null ? (
          <a
            href={submitUrl}
            className="btn-secondary"
            target="_blank"
            rel="noopener noreferrer nofollow"
          >
            Submit on me.aadityad.dev
          </a>
        ) : null}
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
        {showWork && mode !== undefined && chatProvider !== undefined ? (
          <button
            type="button"
            className="btn-quiet"
            disabled={buttonsLocked || provider === undefined}
            onClick={() => void startWork("terminal")}
          >
            Open in terminal
          </button>
        ) : null}
      </div>
    </article>
  );
}

export function PicksList({
  scout,
  pending,
  sessions,
  sessionsError = false,
  chatModels = null,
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
  const hasData = scout.generated_at !== null;
  const groups = useMemo(() => collectPickGroups(scout.inbox), [scout.inbox]);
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

  if (groups.length === 0) {
    let emptyTitle = "No picks right now";
    let emptyLead =
      "When scout sync finds ready items, pairing queue entries, briefings, or snoozed suggestions, they show up here.";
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

  return (
    <div className="pick-list">
      <SyncNotice sync={scout.sync} hasData={hasData} />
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
      {groups.map((group) => {
        const groupHeadingId = `${listId}-${group.id}`;
        return (
          <section key={group.id} className="feed-section" aria-labelledby={groupHeadingId}>
            <h2 id={groupHeadingId} className="feed-section-title">
              {group.label}
            </h2>
            <div className="feed-list">
              {group.items.map((item, index) => (
                <PickCard
                  key={
                    item.slug !== ""
                      ? item.slug.toLowerCase()
                      : canonicalItemKey(item.key) || `${group.id}-${index}`
                  }
                  item={item}
                  groupId={group.id}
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
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
