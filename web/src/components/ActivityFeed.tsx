import type { ActionDispatchResponse, InboxItem, ScoutSummaryResponse } from "@holt/shared";
import { isValidScoutSlug } from "@holt/shared";
import { useEffect, useId, useRef, useState } from "react";
import { checkActionText, fetchScoutItem, postAction, UnauthorizedError } from "../api.js";
import { buildSubmitItemUrl } from "../pick-helpers.js";
import { classifyHref, SafeMarkdown } from "./SafeMarkdown.js";
import { PublicContributions, ScoutComposer } from "./ScoutComposer.js";
import { SyncNotice } from "./SyncNotice.js";

export interface ActivityFeedProps {
  scout: ScoutSummaryResponse;
  hash?: string;
  pendingKeys?: ReadonlySet<string>;
  onSend?: (
    body: { key: string; action: string; title?: string; body?: string },
    signal: AbortSignal,
  ) => Promise<ActionDispatchResponse>;
  onStartWork?: (key: string) => void;
  onUnauthorized?: () => void;
  /** Overrides `GET /api/scout/item/:slug` (tests). */
  loadItem?: (slug: string, signal: AbortSignal) => ReturnType<typeof fetchScoutItem>;
}

type FeedRecord = Record<string, unknown>;

interface LineEntry {
  key: string;
  label?: string;
  text: string;
}

interface ParsedComment {
  author?: string;
  state?: string;
  path?: string;
  at?: string;
  body?: string;
}

const RECENT_LIMIT = 10;

const FIX_LABELS: ReadonlyMap<string, string> = new Map([
  ["refresh", "Refresh draft"],
  ["edit", "Edit text"],
  ["token", "Check token"],
  ["skip", "Skip item"],
  ["none", "No quick fix"],
]);

function isPlainObject(value: unknown): value is FeedRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: FeedRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function numberField(record: FeedRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The rules for links inside reviewer Markdown, limited to absolute `https:` URLs. */
function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const classified = classifyHref(raw);
  return classified.kind === "external" ? classified.href : null;
}

function asInboxItem(item: FeedRecord): InboxItem | undefined {
  const key = stringField(item, "key");
  const slug = stringField(item, "slug");
  if (key === undefined || slug === undefined) {
    return undefined;
  }
  return item as InboxItem;
}

function itemSlug(item: FeedRecord): string {
  return stringField(item, "slug") ?? "";
}

function itemKey(item: FeedRecord): string {
  return stringField(item, "key") ?? "";
}

function itemRepo(item: FeedRecord): string | undefined {
  return stringField(item, "repo");
}

function itemTitle(item: FeedRecord, preferPrTitle = false): string {
  const prObj = isPlainObject(item["pr"]) ? item["pr"] : undefined;
  const prObjTitle = prObj !== undefined ? stringField(prObj, "title") : undefined;
  const candidates = preferPrTitle
    ? [
        stringField(item, "pr_title"),
        prObjTitle,
        stringField(item, "title"),
        stringField(item, "headline"),
        stringField(item, "subject"),
      ]
    : [
        stringField(item, "headline"),
        stringField(item, "title"),
        stringField(item, "pr_title"),
        prObjTitle,
        stringField(item, "subject"),
      ];
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return itemKey(item) || itemSlug(item) || "Untitled item";
}

const KNOWN_LINE_LABELS: readonly { key: string; label: string }[] = [
  { key: "problem", label: "Problem" },
  { key: "sending", label: "Sending" },
  { key: "your_part", label: "Your part" },
];

function extractLines(item: FeedRecord, keysOnly?: readonly string[]): LineEntry[] {
  const rawLines = item["lines"];
  if (Array.isArray(rawLines)) {
    if (keysOnly !== undefined) {
      return [];
    }
    const entries: LineEntry[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const value = rawLines[i];
      if (typeof value === "string" && value !== "") {
        entries.push({ key: String(i), text: value });
      }
    }
    return entries;
  }
  if (!isPlainObject(rawLines)) {
    return [];
  }
  const entries: LineEntry[] = [];
  const seen = new Set<string>();
  for (const { key, label } of KNOWN_LINE_LABELS) {
    if (keysOnly !== undefined && !keysOnly.includes(key)) {
      continue;
    }
    const text = stringField(rawLines, key);
    if (text !== undefined) {
      entries.push({ key, label, text });
      seen.add(key);
    }
  }
  if (keysOnly === undefined) {
    for (const [key, value] of Object.entries(rawLines)) {
      if (seen.has(key) || typeof value !== "string" || value === "") {
        continue;
      }
      entries.push({ key, label: key.replaceAll("_", " "), text: value });
    }
  }
  return entries;
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function failureFix(failure: FeedRecord): string | undefined {
  return stringField(failure, "fix_action") ?? stringField(failure, "fix");
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function waitingText(since: string): string {
  const sinceMs = parseTimestamp(since);
  if (sinceMs === undefined) {
    return `Waiting since ${since}`;
  }
  const minutes = Math.floor((Date.now() - sinceMs) / 60_000);
  if (minutes < 1) {
    return "Started waiting just now";
  }
  if (minutes < 60) {
    return `Waiting ${plural(minutes, "minute")}`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `Waiting ${plural(hours, "hour")}`;
  }
  return `Waiting ${plural(Math.floor(hours / 24), "day")}`;
}

function itemIdentifiers(item: FeedRecord): string[] {
  const slug = itemSlug(item);
  const key = itemKey(item);
  return [...(slug !== "" ? [`slug:${slug}`] : []), ...(key !== "" ? [`key:${key}`] : [])];
}

function collectFailures(scout: ScoutSummaryResponse): FeedRecord[] {
  const seen = new Set<string>();
  const snoozedIds = new Set<string>();
  for (const group of scout.inbox) {
    if (group.id !== "snoozed") {
      continue;
    }
    for (const item of group.items) {
      for (const id of itemIdentifiers(item)) {
        snoozedIds.add(id);
      }
    }
  }
  const collected: FeedRecord[] = [];
  // Inbox rows come first: they carry more than the in-flight row for the same item.
  const candidates: FeedRecord[] = [
    ...scout.inbox.filter((group) => group.id !== "snoozed").flatMap((group) => group.items),
    ...scout.in_flight.filter((item) => !itemIdentifiers(item).some((id) => snoozedIds.has(id))),
  ];
  for (const item of candidates) {
    const failure = item["failure"];
    if (!isPlainObject(failure)) {
      continue;
    }
    const ids = itemIdentifiers(item);
    if (ids.some((id) => seen.has(id))) {
      continue;
    }
    for (const id of ids) {
      seen.add(id);
    }
    collected.push(item);
  }
  return collected;
}

function sortWaitingItems(items: readonly InboxItem[]): InboxItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aOverdue = a.item["overdue"] === true ? 1 : 0;
      const bOverdue = b.item["overdue"] === true ? 1 : 0;
      if (aOverdue !== bOverdue) {
        return bOverdue - aOverdue;
      }
      const aSince = parseTimestamp(stringField(a.item, "since"));
      const bSince = parseTimestamp(stringField(b.item, "since"));
      if (aSince !== undefined && bSince !== undefined && aSince !== bSince) {
        return aSince - bSince;
      }
      if (aSince !== undefined && bSince === undefined) {
        return -1;
      }
      if (aSince === undefined && bSince !== undefined) {
        return 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

function sortBriefingItems(items: readonly InboxItem[]): InboxItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aTime = parseTimestamp(stringField(a.item, "suggested_at"));
      const bTime = parseTimestamp(stringField(b.item, "suggested_at"));
      if (aTime !== undefined && bTime !== undefined && aTime !== bTime) {
        return bTime - aTime;
      }
      if (aTime !== undefined && bTime === undefined) {
        return -1;
      }
      if (aTime === undefined && bTime !== undefined) {
        return 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

function parseComments(item: FeedRecord): ParsedComment[] {
  const rawComments = item["comments"];
  if (!Array.isArray(rawComments)) {
    return [];
  }
  const comments: ParsedComment[] = [];
  for (const entry of rawComments) {
    if (typeof entry === "string") {
      if (entry.trim() !== "") {
        comments.push({ body: entry });
      }
      continue;
    }
    if (!isPlainObject(entry)) {
      continue;
    }
    const rawUser = entry["user"];
    const userLogin =
      typeof rawUser === "string" && rawUser !== ""
        ? rawUser
        : isPlainObject(rawUser)
          ? stringField(rawUser, "login")
          : undefined;
    const rawAuthor = entry["author"];
    const author =
      typeof rawAuthor === "string" && rawAuthor !== ""
        ? rawAuthor
        : isPlainObject(rawAuthor)
          ? stringField(rawAuthor, "login")
          : userLogin;
    const rawBody = entry["body"];
    const body = typeof rawBody === "string" && rawBody.trim() !== "" ? rawBody : undefined;
    const state = stringField(entry, "state");
    const path = stringField(entry, "path");
    const at = stringField(entry, "at") ?? stringField(entry, "created_at");
    if (body !== undefined || author !== undefined || state !== undefined || path !== undefined) {
      comments.push({
        ...(author !== undefined ? { author } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(at !== undefined ? { at } : {}),
        ...(body !== undefined ? { body } : {}),
      });
    }
  }
  return comments;
}

function decodeSlugHash(rawHash: string): string {
  if (!rawHash.startsWith("#")) {
    return "";
  }
  const stripped = rawHash.slice(1);
  if (stripped === "") {
    return "";
  }
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function ItemMeta({ repo, itemKeyValue }: { repo: string | undefined; itemKeyValue: string }) {
  if (repo === undefined && itemKeyValue === "") {
    return null;
  }
  if (repo !== undefined && itemKeyValue !== "" && !itemKeyValue.includes(repo)) {
    return (
      <span className="feed-meta">
        {repo} · {itemKeyValue}
      </span>
    );
  }
  return <span className="feed-meta">{itemKeyValue || repo}</span>;
}

const RUN_COUNT_KEYS = [
  "raw",
  "eligible",
  "candidates",
  "found",
  "matched",
  "selected",
  "errors",
] as const;

function formatRunCounts(run: FeedRecord): string[] {
  const counts: string[] = [];
  for (const key of RUN_COUNT_KEYS) {
    const num = numberField(run, key);
    if (num !== undefined) {
      counts.push(`${key}: ${num}`);
    }
  }
  return counts;
}

function ItemComposer({
  item,
  syncCommit,
  login,
  enabledActions,
  pending,
  onSend,
  onStartWork,
  loadItem,
  onUnauthorized,
}: {
  item: InboxItem;
  syncCommit?: string | null | undefined;
  login?: string | undefined;
  enabledActions?: readonly string[] | undefined;
  pending: boolean;
  onSend: ActivityFeedProps["onSend"];
  onStartWork: ActivityFeedProps["onStartWork"];
  loadItem: ActivityFeedProps["loadItem"];
  onUnauthorized: ActivityFeedProps["onUnauthorized"];
}) {
  const slug = itemSlug(item);
  const statusVal = typeof item["status"] === "string" ? item["status"] : "";
  const refreshAttempts =
    typeof item["refresh_attempts"] === "number" ? item["refresh_attempts"] : -1;
  const failureObj = isPlainObject(item["failure"]) ? item["failure"] : undefined;
  const failureSig =
    failureObj === undefined
      ? ""
      : `${typeof failureObj["why"] === "string" ? failureObj["why"] : ""}|${typeof failureObj["refresh_by"] === "string" ? failureObj["refresh_by"] : ""}`;
  const reloadKey = `${slug}|${syncCommit ?? ""}|${statusVal}|${refreshAttempts}|${failureSig}`;
  const [full, setFull] = useState<InboxItem | null>(null);
  useEffect(() => {
    setFull(null);
    if (!isValidScoutSlug(slug)) {
      return undefined;
    }
    const controller = new AbortController();
    const runner =
      loadItem ??
      ((name: string, signal: AbortSignal) =>
        fetchScoutItem(name, {
          signal,
          ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
        }));
    runner(slug, controller.signal).then(
      (response) => {
        if (!controller.signal.aborted) {
          setFull(response.item);
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          onUnauthorized?.();
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [loadItem, onUnauthorized, reloadKey, slug]);
  return (
    <ScoutComposer
      key={full === null ? `${reloadKey}:summary` : `${reloadKey}:full`}
      item={full ?? item}
      {...(login !== undefined ? { login } : {})}
      enabledActions={enabledActions}
      pending={pending}
      onCheckText={(body, signal) =>
        checkActionText(body, {
          signal,
          ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
        })
      }
      onSend={
        onSend ??
        ((body, signal) =>
          postAction(body, {
            signal,
            ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
          }))
      }
      {...(onStartWork !== undefined ? { onStartWork } : {})}
    />
  );
}

export function ActivityFeed({
  scout,
  hash,
  pendingKeys,
  onSend,
  onStartWork,
  onUnauthorized,
  loadItem,
}: ActivityFeedProps) {
  // Generated, so a section heading can never share an id with an item slug.
  const headingId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [windowHash, setWindowHash] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.hash : "",
  );
  const [highlightedSlug, setHighlightedSlug] = useState<string>("");

  useEffect(() => {
    if (typeof window === "undefined") {
      return undefined;
    }
    const onHashChange = () => {
      setWindowHash(window.location.hash);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  // A router passes "" when the fragment is gone, which fires no `hashchange`.
  const effectiveHash = hash !== undefined ? hash : windowHash;
  const targetSlug = decodeSlugHash(effectiveHash);

  useEffect(() => {
    if (targetSlug === "") {
      setHighlightedSlug("");
      return;
    }
    const container = containerRef.current;
    if (container === null) {
      return;
    }
    const element = document.getElementById(targetSlug);
    if (element !== null && container.contains(element) && element.dataset["feedCard"] === "true") {
      setHighlightedSlug(targetSlug);
      if (typeof element.scrollIntoView === "function") {
        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        element.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
      }
    } else {
      setHighlightedSlug("");
    }
  }, [targetSlug, scout]);

  const hasData = scout.generated_at !== null;
  const failures = collectFailures(scout);
  const failureFixById = new Map<string, string>();
  const failureComposerIds = new Set<string>();
  for (const failed of failures) {
    const ids = itemIdentifiers(failed);
    if (asInboxItem(failed) !== undefined) {
      for (const id of ids) {
        failureComposerIds.add(id);
      }
    }
    const failure = failed["failure"];
    const fix = isPlainObject(failure) ? failureFix(failure) : undefined;
    if (fix !== undefined) {
      for (const id of ids) {
        failureFixById.set(id, fix);
      }
    }
  }
  const waitingGroup = scout.inbox.find((group) => group.id === "waiting");
  const waitingItems = sortWaitingItems(waitingGroup?.items ?? []);
  const readyGroup = scout.inbox.find((group) => group.id === "ready");
  const readyItems = readyGroup?.items ?? [];
  const briefingsGroup = scout.inbox.find((group) => group.id === "briefings");
  const briefingItems = sortBriefingItems(briefingsGroup?.items ?? []);
  const recentActions = scout.log.actions.slice(0, RECENT_LIMIT); // newest first already
  const recentRuns = scout.log.runs.slice(0, RECENT_LIMIT);

  const isAllEmpty =
    failures.length === 0 &&
    waitingItems.length === 0 &&
    readyItems.length === 0 &&
    briefingItems.length === 0 &&
    recentActions.length === 0 &&
    recentRuns.length === 0;

  const hasPublic = scout.public_prs !== undefined && scout.public_prs.length > 0;
  if (isAllEmpty && !hasPublic) {
    return (
      <div ref={containerRef} className="activity-feed">
        <SyncNotice sync={scout.sync} hasData={hasData} />
        <div className="card feed-empty">
          <p className="feed-empty-text">
            {hasData ? "Nothing needs you" : "Scout data is not available yet."}
          </p>
        </div>
      </div>
    );
  }

  const claimedIds = new Set<string>();
  const claimDomId = (slug: string): string | undefined => {
    if (!isValidScoutSlug(slug) || claimedIds.has(slug)) {
      return undefined;
    }
    claimedIds.add(slug);
    return slug;
  };

  const isPending = (key: string): boolean => {
    return key !== "" && pendingKeys?.has(key) === true;
  };

  return (
    <div ref={containerRef} className="activity-feed">
      <SyncNotice sync={scout.sync} hasData={hasData} />
      {isAllEmpty ? (
        <div className="card feed-empty">
          <p className="feed-empty-text">
            {hasData ? "Nothing needs you" : "Scout data is not available yet."}
          </p>
        </div>
      ) : null}
      {failures.length > 0 ? (
        <section
          className="feed-section feed-section--failure"
          aria-labelledby={`${headingId}-failures`}
        >
          <h2
            id={`${headingId}-failures`}
            className="feed-section-title feed-section-title--failure"
          >
            Couldn&apos;t send
          </h2>
          <div className="feed-list">
            {failures.map((item, idx) => {
              const failure = item["failure"] as FeedRecord;
              const slug = itemSlug(item);
              const key = itemKey(item);
              const domId = claimDomId(slug);
              const highlighted = domId !== undefined && highlightedSlug === domId;
              const plain = stringField(failure, "plain");
              const why = stringField(failure, "why");
              const refreshBy = stringField(failure, "refresh_by");
              const fix = failureFix(failure);
              const needsWorkerAction = fix !== undefined && fix !== "none";
              const workerUrl = needsWorkerAction
                ? buildSubmitItemUrl(scout.submit_url, slug)
                : null;

              return (
                <article
                  key={slug || key || `failure-${idx}`}
                  id={domId}
                  data-feed-card={domId !== undefined ? "true" : undefined}
                  className={`card feed-card feed-card--failure${highlighted ? " feed-card--highlighted" : ""}`}
                >
                  <div className="feed-card-header">
                    <div>
                      <h3 className="feed-card-title">{itemTitle(item)}</h3>
                      <ItemMeta repo={itemRepo(item)} itemKeyValue={key} />
                    </div>
                    <div className="feed-badges">
                      {fix !== undefined ? (
                        <span className="badge badge--failure">{FIX_LABELS.get(fix) ?? fix}</span>
                      ) : null}
                      {isPending(key) ? (
                        <span className="badge badge--pending">waiting for GitHub</span>
                      ) : null}
                    </div>
                  </div>
                  {plain !== undefined ? <p className="feed-line">{plain}</p> : null}
                  {why !== undefined ? <p className="feed-why">{why}</p> : null}
                  {refreshBy !== undefined ? (
                    <p className="feed-meta">Refresh by {refreshBy}</p>
                  ) : null}
                  {workerUrl !== null ? (
                    <div className="feed-actions">
                      <a
                        href={workerUrl}
                        className="feed-link"
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                      >
                        Open in Worker
                      </a>
                    </div>
                  ) : null}
                  {(() => {
                    const inboxItem = asInboxItem(item);
                    return inboxItem === undefined ? null : (
                      <ItemComposer
                        item={inboxItem}
                        syncCommit={scout.sync.commit}
                        login={scout.login}
                        enabledActions={scout.enabled_actions}
                        pending={isPending(key)}
                        onSend={onSend}
                        onStartWork={onStartWork}
                        loadItem={loadItem}
                        onUnauthorized={onUnauthorized}
                      />
                    );
                  })()}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {waitingItems.length > 0 ? (
        <section className="feed-section" aria-labelledby={`${headingId}-waiting`}>
          <h2 id={`${headingId}-waiting`} className="feed-section-title">
            Waiting on you
          </h2>
          <div className="feed-list">
            {waitingItems.map((item, idx) => {
              const slug = itemSlug(item);
              const key = itemKey(item);
              const domId = claimDomId(slug);
              const highlighted = domId !== undefined && highlightedSlug === domId;
              const overdue = item["overdue"] === true;
              const since = stringField(item, "since");
              const followup = isPlainObject(item["followup"]) ? item["followup"] : undefined;
              const followupKind =
                stringField(item, "followup_kind") ??
                (followup !== undefined ? stringField(followup, "kind") : undefined);
              const lines = extractLines(item);
              const prUrl = safeHttpsUrl(item["pr_url"]);
              const comments = parseComments(item);

              return (
                <article
                  key={slug || key || `waiting-${idx}`}
                  id={domId}
                  data-feed-card={domId !== undefined ? "true" : undefined}
                  className={`card feed-card${highlighted ? " feed-card--highlighted" : ""}`}
                >
                  <div className="feed-card-header">
                    <div>
                      <h3 className="feed-card-title">{itemTitle(item, true)}</h3>
                      <ItemMeta repo={itemRepo(item)} itemKeyValue={key} />
                    </div>
                    <div className="feed-badges">
                      {overdue ? <span className="badge badge--overdue">Overdue</span> : null}
                      {followupKind === "small" ? (
                        <span className="badge badge--small">Small</span>
                      ) : followupKind === "discuss" ? (
                        <span className="badge badge--discuss">Discuss</span>
                      ) : null}
                      {isPending(key) ? (
                        <span className="badge badge--pending">waiting for GitHub</span>
                      ) : null}
                    </div>
                  </div>
                  {since !== undefined ? (
                    <p className="feed-meta" title={since}>
                      {waitingText(since)}
                    </p>
                  ) : null}
                  {followupKind === "discuss" ? (
                    <p className="feed-discuss-note">Discuss — take this to a work session.</p>
                  ) : null}
                  {lines.length > 0 ? (
                    <div className="feed-lines">
                      {lines.map((line) => (
                        <p key={line.key} className="feed-line">
                          {line.label !== undefined ? (
                            <strong className="feed-line-label">{line.label}: </strong>
                          ) : null}
                          {line.text}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  {comments.length > 0 ? (
                    <div className="feed-comments">
                      {comments.map((comment, cIdx) => (
                        <div key={cIdx} className="feed-comment">
                          {comment.author !== undefined ||
                          comment.state !== undefined ||
                          comment.path !== undefined ||
                          comment.at !== undefined ? (
                            <div className="feed-comment-meta">
                              {comment.author !== undefined ? (
                                <strong>{comment.author}</strong>
                              ) : null}
                              {comment.state !== undefined ? <span>{comment.state}</span> : null}
                              {comment.path !== undefined ? <code>{comment.path}</code> : null}
                              {comment.at !== undefined ? <span>{comment.at}</span> : null}
                            </div>
                          ) : null}
                          {comment.body !== undefined ? (
                            <SafeMarkdown className="feed-comment-body">
                              {comment.body}
                            </SafeMarkdown>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {prUrl !== null ? (
                    <div className="feed-actions">
                      <a
                        href={prUrl}
                        className="feed-link"
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                      >
                        View PR
                      </a>
                    </div>
                  ) : null}
                  <ItemComposer
                    item={item}
                    syncCommit={scout.sync.commit}
                    login={scout.login}
                    enabledActions={scout.enabled_actions}
                    pending={isPending(key)}
                    onSend={onSend}
                    onStartWork={onStartWork}
                    loadItem={loadItem}
                    onUnauthorized={onUnauthorized}
                  />
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {readyItems.length > 0 ? (
        <section className="feed-section" aria-labelledby={`${headingId}-ready`}>
          <h2 id={`${headingId}-ready`} className="feed-section-title">
            Ready to send
          </h2>
          <div className="feed-list">
            {readyItems.map((item, idx) => {
              const slug = itemSlug(item);
              const key = itemKey(item);
              const domId = claimDomId(slug);
              const highlighted = domId !== undefined && highlightedSlug === domId;
              const lines = extractLines(item);
              const failure = isPlainObject(item["failure"]) ? item["failure"] : undefined;
              const resolvedFix =
                (failure !== undefined ? failureFix(failure) : undefined) ??
                itemIdentifiers(item)
                  .map((id) => failureFixById.get(id))
                  .find((value) => value !== undefined);
              const noQuickFix = resolvedFix === "none";
              const workerUrl = noQuickFix ? null : buildSubmitItemUrl(scout.submit_url, slug);

              return (
                <article
                  key={slug || key || `ready-${idx}`}
                  id={domId}
                  data-feed-card={domId !== undefined ? "true" : undefined}
                  className={`card feed-card${highlighted ? " feed-card--highlighted" : ""}`}
                >
                  <div className="feed-card-header">
                    <div>
                      <h3 className="feed-card-title">{itemTitle(item)}</h3>
                      <ItemMeta repo={itemRepo(item)} itemKeyValue={key} />
                    </div>
                    <div className="feed-badges">
                      {isPending(key) ? (
                        <span className="badge badge--pending">waiting for GitHub</span>
                      ) : null}
                    </div>
                  </div>
                  {lines.length > 0 ? (
                    <div className="feed-lines">
                      {lines.map((line) => (
                        <p key={line.key} className="feed-line">
                          {line.label !== undefined ? (
                            <strong className="feed-line-label">{line.label}: </strong>
                          ) : null}
                          {line.text}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  {noQuickFix ? (
                    <p className="feed-meta">
                      Sending failed with no quick fix. See &ldquo;Couldn&apos;t send&rdquo; above.
                    </p>
                  ) : null}
                  {workerUrl !== null ? (
                    <div className="feed-actions">
                      <a
                        href={workerUrl}
                        className="feed-link"
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                      >
                        Submit on Worker
                      </a>
                    </div>
                  ) : null}
                  {itemIdentifiers(item).some((id) => failureComposerIds.has(id)) ? null : (
                    <ItemComposer
                      item={item}
                      syncCommit={scout.sync.commit}
                      login={scout.login}
                      enabledActions={scout.enabled_actions}
                      pending={isPending(key)}
                      onSend={onSend}
                      onStartWork={onStartWork}
                      loadItem={loadItem}
                      onUnauthorized={onUnauthorized}
                    />
                  )}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {briefingItems.length > 0 ? (
        <section className="feed-section" aria-labelledby={`${headingId}-briefings`}>
          <h2 id={`${headingId}-briefings`} className="feed-section-title">
            New briefings
          </h2>
          <div className="feed-list">
            {briefingItems.map((item, idx) => {
              const slug = itemSlug(item);
              const key = itemKey(item);
              const domId = claimDomId(slug);
              const highlighted = domId !== undefined && highlightedSlug === domId;
              const projectIntro = stringField(item, "project_intro");
              const fieldObj = isPlainObject(item["field"]) ? item["field"] : undefined;
              const fieldLabel =
                fieldObj !== undefined ? stringField(fieldObj, "label") : undefined;
              const problemLines = extractLines(item, ["problem"]);

              return (
                <article
                  key={slug || key || `briefing-${idx}`}
                  id={domId}
                  data-feed-card={domId !== undefined ? "true" : undefined}
                  className={`card feed-card${highlighted ? " feed-card--highlighted" : ""}`}
                >
                  <div className="feed-card-header">
                    <div>
                      <h3 className="feed-card-title">{itemTitle(item)}</h3>
                      <ItemMeta repo={itemRepo(item)} itemKeyValue={key} />
                    </div>
                    <div className="feed-badges">
                      {fieldLabel !== undefined ? (
                        <span className="badge">{fieldLabel}</span>
                      ) : null}
                      {isPending(key) ? (
                        <span className="badge badge--pending">waiting for GitHub</span>
                      ) : null}
                    </div>
                  </div>
                  {projectIntro !== undefined ? <p className="feed-line">{projectIntro}</p> : null}
                  {problemLines.map((line) => (
                    <p key={line.key} className="feed-line">
                      {line.text}
                    </p>
                  ))}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {recentActions.length > 0 || recentRuns.length > 0 ? (
        <section className="feed-section" aria-labelledby={`${headingId}-recent`}>
          <h2 id={`${headingId}-recent`} className="feed-section-title">
            Recent activity
          </h2>
          <div className="card feed-recent">
            {recentActions.length > 0 ? (
              <div className="feed-recent-group">
                <h3 className="feed-recent-subtitle">Actions</h3>
                <ul className="feed-recent-list">
                  {recentActions.map((entry, idx) => {
                    if (typeof entry === "string") {
                      return (
                        <li key={idx} className="feed-recent-row">
                          <span>{entry}</span>
                        </li>
                      );
                    }
                    if (!isPlainObject(entry)) {
                      return (
                        <li key={idx} className="feed-recent-row">
                          <span>{String(entry)}</span>
                        </li>
                      );
                    }
                    const action =
                      stringField(entry, "action") ??
                      stringField(entry, "kind") ??
                      stringField(entry, "type") ??
                      "action";
                    const target =
                      stringField(entry, "key") ??
                      stringField(entry, "target") ??
                      stringField(entry, "slug");
                    const result =
                      stringField(entry, "result") ??
                      stringField(entry, "outcome") ??
                      stringField(entry, "status");
                    const timestamp =
                      stringField(entry, "at") ??
                      stringField(entry, "ts") ??
                      stringField(entry, "timestamp") ??
                      stringField(entry, "created_at");

                    return (
                      <li key={idx} className="feed-recent-row">
                        <span className="feed-recent-main">
                          <strong>{action}</strong>
                          {target !== undefined ? ` · ${target}` : ""}
                          {result !== undefined ? ` — ${result}` : ""}
                        </span>
                        {timestamp !== undefined ? (
                          <span className="feed-meta">{timestamp}</span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {recentRuns.length > 0 ? (
              <div className="feed-recent-group">
                <h3 className="feed-recent-subtitle">Nightly runs</h3>
                <ul className="feed-recent-list">
                  {recentRuns.map((entry, idx) => {
                    if (!isPlainObject(entry)) {
                      return (
                        <li key={idx} className="feed-recent-row">
                          <span>{String(entry)}</span>
                        </li>
                      );
                    }
                    const timestamp =
                      stringField(entry, "at") ??
                      stringField(entry, "ts") ??
                      stringField(entry, "timestamp") ??
                      stringField(entry, "date") ??
                      stringField(entry, "generated_at") ??
                      stringField(entry, "created_at");
                    const counts = formatRunCounts(entry);

                    return (
                      <li key={idx} className="feed-recent-row">
                        <span className="feed-recent-main">
                          {counts.length > 0 ? counts.join(" · ") : "Scan completed"}
                        </span>
                        {timestamp !== undefined ? (
                          <span className="feed-meta">{timestamp}</span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
      {hasPublic && scout.public_prs !== undefined ? (
        <PublicContributions
          prs={scout.public_prs}
          featuredLimit={scout.limits?.featured ?? 3}
          summaryLimit={scout.limits?.summary ?? 200}
          enabledActions={scout.enabled_actions}
          {...(pendingKeys !== undefined ? { pendingKeys } : {})}
          onSend={
            onSend ??
            ((body, signal) =>
              postAction(body, {
                signal,
                ...(onUnauthorized !== undefined ? { onUnauthorized } : {}),
              }))
          }
        />
      ) : null}
    </div>
  );
}
