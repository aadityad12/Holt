import type { InboxItem, PublicPr } from "@holt/shared";
import { useEffect, useId, useRef, useState } from "react";
import {
  DISCLOSURE_BLOCK,
  localActionProblems,
  refreshNeedsLaptop,
  SUMMARY_MAX,
} from "../action-text.js";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { modeFromItem, stringField } from "../pick-helpers.js";

type SendBody = { key: string; action: string; title?: string; body?: string };
type CheckBody = SendBody & { disclosure?: string | null };
type SendResult = { ok: boolean; error?: string };

export interface ScoutComposerProps {
  /** The briefing is on screen already: do not repeat its summary and risks. */
  briefingShown?: boolean;
  item: InboxItem;
  login?: string;
  enabledActions?: readonly string[] | undefined;
  pending?: boolean;
  onCheckText?: (
    body: CheckBody,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; problems: string[] }>;
  onSend?: (body: SendBody, signal: AbortSignal) => Promise<SendResult>;
  onStartWork?: (key: string) => void;
}

function allowed(action: string, enabled: readonly string[] | undefined): boolean {
  return enabled?.includes(action) === true;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((line): line is string => typeof line === "string" && line !== "");
}

function risksText(value: unknown): string | undefined {
  if (typeof value === "string" && value !== "") {
    return value;
  }
  const lines = textList(value);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** A diff, shown as text. Nothing in it is parsed as HTML. */
export function PatchView({ patch }: { patch: string }) {
  return (
    <pre className="patch-view">
      <code>{patch}</code>
    </pre>
  );
}

const TEXT_ASK = new Set(["submit", "post", "followup"]);
const CHECK_DELAY_MS = 250;

const CONFIRM: Record<string, (repo: string, login: string, target: string) => string> = {
  submit: (repo, login) => `Open a PR on ${repo} as ${login}?`,
  post: (_repo, login, target) => `Post this comment on ${target} as ${login}?`,
  followup: (repo, login) => `Push the fix and post your reply on ${repo} as ${login}?`,
  refresh: (repo, login) =>
    `Rebuild this change on ${repo}'s latest code and open the PR as ${login} if it still works?`,
};

export function ScoutComposer({
  item,
  login = "you",
  enabledActions,
  pending = false,
  onCheckText,
  onSend,
  onStartWork,
  briefingShown = false,
}: ScoutComposerProps) {
  const pr = record(item["pr"]);
  const followup = record(item["followup"]);
  const failure = record(item["failure"]);
  const briefing = record(item["briefing"]);
  const kind = stringField(item, "kind") ?? "pr";
  const isPr = kind === "pr";
  const status = stringField(item, "status") ?? "";
  const repo = stringField(item, "repo") ?? item.key;
  const disclosure =
    (pr !== undefined ? stringField(pr, "disclosure") : undefined) ??
    stringField(item, "disclosure") ??
    null;
  const readyPatch = typeof item["patch"] === "string" ? item["patch"] : "";
  const post = typeof item["post"] === "string" ? item["post"] : "";
  const summary = (briefing !== undefined ? stringField(briefing, "summary") : undefined) ?? "";
  const risks = briefing !== undefined ? risksText(briefing["risks"]) : undefined;
  const followupKind =
    (followup !== undefined ? stringField(followup, "kind") : undefined) ??
    stringField(item, "followup_kind");
  const followupDone = followup?.["done"] === true;
  const aiPostsForbidden = briefing?.["ai_posts_forbidden"] === true;
  const prepareRequested =
    item["prepare_requested_at"] !== undefined &&
    item["prepare_requested_at"] !== null &&
    item["prepare_requested_at"] !== "";
  const reply =
    followup !== undefined && typeof followup["reply"] === "string" ? followup["reply"] : "";
  const followupPatch =
    followup !== undefined && typeof followup["patch"] === "string" ? followup["patch"] : "";
  const talking = followup !== undefined ? textList(followup["talking_points"]) : [];
  const mode = modeFromItem(item);
  const pairing = item["pairing"] === true;
  const refreshPending = item["refresh_pending"] === true;
  const attempts = item["refresh_attempts"];
  const laptop = refreshNeedsLaptop({
    refresh_attempts: item["refresh_attempts"],
    failure: item["failure"],
  });
  const canRefresh =
    isPr &&
    failure !== undefined &&
    stringField(failure, "fix_action") === "refresh" &&
    !refreshPending &&
    !laptop &&
    allowed("refresh", enabledActions);
  const showReady =
    (status === "ready" || status === "approved") &&
    mode === "draft" &&
    !aiPostsForbidden &&
    allowed(isPr ? "submit" : "post", enabledActions);
  const showFollowup =
    followup !== undefined && !followupDone && allowed("followup", enabledActions);
  const showApprove = status === "ready" && allowed("approve", enabledActions);
  const showPrepare =
    status === "suggested" &&
    !pairing &&
    mode === "draft" &&
    !prepareRequested &&
    !aiPostsForbidden &&
    allowed("prepare", enabledActions);
  const showRequested = status === "suggested" && prepareRequested;
  const showFailure = failure !== undefined;
  const showDiscuss = followupKind === "discuss" && onStartWork !== undefined;
  const showLaptop = laptop && onStartWork !== undefined;

  const initialTitle = pr !== undefined ? (stringField(pr, "title") ?? "") : "";
  const initialBody = isPr ? (pr !== undefined ? (stringField(pr, "body") ?? "") : "") : post;
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(showFollowup && followupKind === "small" ? reply : initialBody);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remote, setRemote] = useState<string[]>([]);
  const checkedKey = useRef<string | null>(null);
  const guard = useRef(false);
  const titleId = useId();

  const textAction =
    showFollowup && followupKind === "small" ? "followup" : isPr ? "submit" : "post";
  const checking =
    (showReady && allowed(isPr ? "submit" : "post", enabledActions)) ||
    (showFollowup && followupKind === "small");
  const local = checking
    ? localActionProblems(textAction, textAction === "post" ? "" : title, body, disclosure)
    : [];
  const problems = [...local, ...remote];
  const locked = pending || busy;
  const checkKey = `${item.key}\0${textAction}\0${textAction === "submit" ? title : ""}\0${body}\0${disclosure ?? ""}`;

  useEffect(() => {
    if (onCheckText === undefined || !checking || local.length > 0) {
      checkedKey.current = null;
      setRemote([]);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => {
      onCheckText(
        {
          key: item.key,
          action: textAction,
          ...(textAction === "submit" ? { title } : {}),
          body,
          disclosure,
        },
        controller.signal,
      ).then(
        (result) => {
          if (active) {
            checkedKey.current = result.ok ? checkKey : null;
            setRemote(result.ok ? [] : result.problems);
          }
        },
        () => {
          if (active && !controller.signal.aborted) {
            checkedKey.current = null;
            setRemote(["the text checker could not be run"]);
          }
        },
      );
    }, CHECK_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    body,
    checkKey,
    checking,
    disclosure,
    item.key,
    local.length,
    onCheckText,
    textAction,
    title,
  ]);

  if (
    !showReady &&
    !showFollowup &&
    !showApprove &&
    !showPrepare &&
    !showRequested &&
    !showFailure &&
    !canRefresh &&
    !showDiscuss &&
    !showLaptop
  ) {
    return null;
  }

  async function send(payload: SendBody) {
    if (guard.current || pending || onSend === undefined) {
      return;
    }
    guard.current = true;
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    try {
      if (
        TEXT_ASK.has(payload.action) &&
        onCheckText !== undefined &&
        checkedKey.current !== checkKey
      ) {
        const result = await onCheckText(
          {
            key: item.key,
            action: payload.action,
            ...(payload.action === "submit" ? { title } : {}),
            body,
            disclosure,
          },
          controller.signal,
        );
        if (!result.ok) {
          checkedKey.current = null;
          setRemote(result.problems);
          setConfirm(null);
          return;
        }
        checkedKey.current = checkKey;
        setRemote([]);
      }
      const outcome = await onSend(payload, controller.signal);
      if (!outcome.ok) {
        setError(outcome.error ?? "Request failed.");
        return;
      }
      setConfirm(null);
    } catch (caught) {
      setError(sendError(caught));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  function ask(action: string) {
    if (locked || (TEXT_ASK.has(action) && problems.length > 0)) {
      return;
    }
    if (CONFIRM[action] !== undefined) {
      setConfirm(action);
      return;
    }
    void send({ key: item.key, action });
  }

  const target =
    stringField(item, "post_target") ??
    (briefing !== undefined ? stringField(briefing, "post_target") : undefined) ??
    repo;
  const confirmText =
    confirm !== null && CONFIRM[confirm] !== undefined
      ? CONFIRM[confirm](repo, login, target)
      : null;

  return (
    <div className="scout-composer">
      {showRequested ? (
        <p className="composer-summary">
          Requested for tonight. The next nightly run will try to prepare it.
        </p>
      ) : null}
      {summary !== "" && !briefingShown ? <p className="composer-summary">{summary}</p> : null}
      {risks !== undefined && !briefingShown ? (
        <p className="composer-risks">
          <strong>Main risk: </strong>
          {risks}
        </p>
      ) : null}
      {readyPatch !== "" && showReady ? <PatchView patch={readyPatch} /> : null}
      {showFailure && failure !== undefined ? (
        <div className="composer-failure" role="status">
          {stringField(failure, "plain") !== undefined ? (
            <p>{stringField(failure, "plain")}</p>
          ) : null}
          {stringField(failure, "why") !== undefined ? <p>{stringField(failure, "why")}</p> : null}
          {stringField(failure, "refresh_by") !== undefined ? (
            <p>Refresh by {stringField(failure, "refresh_by")}, or it becomes a laptop briefing.</p>
          ) : null}
          {typeof attempts === "number" ? <p>{failedRefreshLabel(attempts)}</p> : null}
          {laptop ? <p>This is a laptop briefing now. Take it to a work session.</p> : null}
          {refreshPending ? <p>Refreshing. The draft is being rebuilt.</p> : null}
        </div>
      ) : null}
      {showReady && isPr ? (
        <div className="composer-fields">
          <label className="composer-field" htmlFor={`${titleId}-title`}>
            Title
            <input
              id={`${titleId}-title`}
              name="title"
              value={title}
              maxLength={256}
              onChange={(event) => {
                setTitle(event.target.value);
                setConfirm(null);
              }}
            />
          </label>
          {disclosure !== null ? (
            <p className="disclosure-lock">
              <strong>Keep this sentence in the description.</strong> The project asks for it:{" "}
              <mark>{disclosure}</mark>
            </p>
          ) : null}
          <label className="composer-field" htmlFor={`${titleId}-body`}>
            Description
            <textarea
              id={`${titleId}-body`}
              name="body"
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setConfirm(null);
              }}
            />
          </label>
        </div>
      ) : null}
      {showReady && !isPr ? (
        <label className="composer-field" htmlFor={`${titleId}-comment`}>
          Comment
          <textarea
            id={`${titleId}-comment`}
            name="body"
            value={body}
            onChange={(event) => {
              setBody(event.target.value);
              setConfirm(null);
            }}
          />
        </label>
      ) : null}
      {showFollowup && followupKind === "small" ? (
        <div className="composer-fields">
          {followupPatch !== "" ? <PatchView patch={followupPatch} /> : null}
          <label className="composer-field" htmlFor={`${titleId}-reply`}>
            Reply
            <textarea
              id={`${titleId}-reply`}
              name="body"
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setConfirm(null);
              }}
            />
          </label>
        </div>
      ) : null}
      {followupKind === "discuss" && followup !== undefined ? (
        <div className="composer-discuss">
          {talking.length > 0 ? (
            <ul>
              {talking.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            <p>Talking points are on the item.</p>
          )}
        </div>
      ) : null}
      {problems.length > 0 ? (
        <p className="error-text" role="alert">
          {problems[0] === DISCLOSURE_BLOCK ? DISCLOSURE_BLOCK : problems[0]}
        </p>
      ) : null}
      {error !== null ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {confirmText !== null ? (
        <div className="pick-skip-confirm" role="group" aria-label="Confirm action">
          <p>{confirmText}</p>
          <div className="pick-skip-buttons">
            <button
              type="button"
              className="btn-primary"
              disabled={
                locked || (confirm !== null && TEXT_ASK.has(confirm) && problems.length > 0)
              }
              onClick={() => {
                const action = confirm ?? "";
                const payload: SendBody = { key: item.key, action };
                if (action === "submit") {
                  payload.title = title;
                  payload.body = body;
                } else if (action === "post" || action === "followup") {
                  payload.body = body;
                }
                void send(payload);
              }}
            >
              Confirm
            </button>
            <button type="button" className="btn-secondary" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      <div className="composer-actions">
        {canRefresh ? (
          <button
            type="button"
            className="btn-primary"
            disabled={locked}
            onClick={() => ask("refresh")}
          >
            Refresh &amp; send
          </button>
        ) : null}
        {laptop && onStartWork !== undefined ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => onStartWork(item.key)}
          >
            Take it to a work session
          </button>
        ) : null}
        {showReady && isPr && allowed("submit", enabledActions) ? (
          <button
            type="button"
            className="btn-primary"
            disabled={locked || problems.length > 0}
            onClick={() => ask("submit")}
          >
            Submit PR
          </button>
        ) : null}
        {showReady && !isPr && allowed("post", enabledActions) ? (
          <button
            type="button"
            className="btn-primary"
            disabled={locked || problems.length > 0}
            onClick={() => ask("post")}
          >
            Post comment
          </button>
        ) : null}
        {showFollowup && followupKind === "small" ? (
          <button
            type="button"
            className="btn-primary"
            disabled={locked || problems.length > 0}
            onClick={() => ask("followup")}
          >
            {followupPatch !== "" ? "Push fix & reply" : "Post reply"}
          </button>
        ) : null}
        {showDiscuss ? (
          <button
            type="button"
            className="btn-primary"
            disabled={locked}
            onClick={() => onStartWork(item.key)}
          >
            Take it to a work session
          </button>
        ) : null}
        {showApprove ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => ask("approve")}
          >
            Approve
          </button>
        ) : null}
        {showPrepare ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => ask("prepare")}
          >
            Prepare this
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface PublicContributionsProps {
  prs: readonly PublicPr[];
  featuredLimit: number;
  summaryLimit?: number;
  enabledActions?: readonly string[] | undefined;
  pendingKeys?: ReadonlySet<string>;
  onSend?: (body: SendBody, signal: AbortSignal) => Promise<SendResult>;
}

export function PublicContributions({
  prs,
  featuredLimit,
  summaryLimit = SUMMARY_MAX,
  enabledActions,
  pendingKeys,
  onSend,
}: PublicContributionsProps) {
  const featuredCount = prs.filter((pr) => pr.featured).length;
  const full = featuredCount >= featuredLimit;
  if (prs.length === 0) {
    return null;
  }
  return (
    <details className="card disclosure public-contributions">
      <summary>
        <h2 className="feed-section-title">Public page</h2>
      </summary>
      <p className="page-lead">
        Featured {featuredCount}/{featuredLimit}. The public page itself stays on the Worker and
        updates nightly.
      </p>
      <ul className="public-pr-list">
        {prs.map((pr) => (
          <PublicRow
            key={pr.key}
            pr={pr}
            full={full}
            summaryLimit={summaryLimit}
            enabledActions={enabledActions}
            pending={pendingKeys?.has(pr.key) === true}
            onSend={onSend}
          />
        ))}
      </ul>
    </details>
  );
}

function PublicRow({
  pr,
  full,
  summaryLimit,
  enabledActions,
  pending,
  onSend,
}: {
  pr: PublicPr;
  full: boolean;
  summaryLimit: number;
  enabledActions: readonly string[] | undefined;
  pending: boolean;
  onSend: PublicContributionsProps["onSend"];
}) {
  const [editing, setEditing] = useState(false);
  const [line, setLine] = useState(pr.summary);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const guard = useRef(false);
  const merged = pr.status === "merged";
  const collapsed = line.replace(/\s+/g, " ").trim();
  const summaryProblems = localActionProblems("summary", "", collapsed, null);

  async function send(action: string, body?: string) {
    if (guard.current || pending || onSend === undefined) {
      return;
    }
    guard.current = true;
    setBusy(true);
    setError(null);
    const controller = new AbortController();
    try {
      const outcome = await onSend(
        { key: pr.key, action, ...(body === undefined ? {} : { body }) },
        controller.signal,
      );
      if (!outcome.ok) {
        setError(outcome.error ?? "Request failed.");
        return;
      }
      setEditing(false);
    } catch (caught) {
      setError(sendError(caught));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }

  const locked = pending || busy;
  return (
    <li className="public-pr">
      <div className="public-pr-head">
        <span className="badge">{merged ? "Merged" : "In review"}</span>
        <span className="feed-meta">{pr.key}</span>
        {pr.featured ? <span className="badge">Featured</span> : null}
      </div>
      <p>{pr.summary !== "" ? pr.summary : pr.title}</p>
      {pr.summary !== "" ? (
        <p className="feed-meta">{pr.title}</p>
      ) : (
        <p className="feed-meta">No impact line yet.</p>
      )}
      <div className="composer-actions">
        {merged && allowed(pr.featured ? "unfeature" : "feature", enabledActions) ? (
          <button
            type="button"
            className="btn-secondary"
            aria-pressed={pr.featured}
            disabled={locked || (!pr.featured && full)}
            title={!pr.featured && full ? `${featuredLabel(full)}` : undefined}
            onClick={() => void send(pr.featured ? "unfeature" : "feature")}
          >
            {pr.featured ? "Remove from featured" : "Feature this PR"}
          </button>
        ) : null}
        {allowed("summary", enabledActions) ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={locked}
            onClick={() => setEditing((open) => !open)}
          >
            Edit impact line
          </button>
        ) : null}
      </div>
      {editing ? (
        <label className="composer-field">
          Impact line, one line, max {summaryLimit}
          <input
            name="body"
            type="text"
            maxLength={summaryLimit}
            value={line}
            onChange={(event) => setLine(event.target.value.replace(/[\r\n]/g, ""))}
          />
          <span className="summary-count">
            {collapsed.length}/{summaryLimit}
          </span>
          <button
            type="button"
            className="btn-primary"
            disabled={locked || summaryProblems.length > 0}
            onClick={() => void send("summary", collapsed)}
          >
            Save
          </button>
        </label>
      ) : null}
      {summaryProblems.length > 0 && editing ? (
        <p className="error-text" role="alert">
          {summaryProblems[0]}
        </p>
      ) : null}
      {error !== null ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function featuredLabel(full: boolean): string {
  return full ? "The featured list is full. Unfeature one first." : "";
}

function failedRefreshLabel(attempts: number): string {
  return attempts === 1 ? "1 failed refresh" : `${attempts} failed refreshes`;
}

function sendError(caught: unknown): string | null {
  if (caught instanceof UnauthorizedError) {
    return null;
  }
  if (caught instanceof ApiResponseError) {
    return caught.detail ?? caught.message;
  }
  return caught instanceof Error ? caught.message : "Request failed.";
}
