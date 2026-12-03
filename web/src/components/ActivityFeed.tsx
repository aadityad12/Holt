import type { InboxItem, ScoutSummaryResponse } from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { SafeMarkdown } from "./SafeMarkdown.js";

export interface PendingActionInfo {
  action?: string;
  status?: string;
}

export interface ActivityFeedProps {
  scout: ScoutSummaryResponse;
  hash?: string;
  pendingKeys?: ReadonlySet<string>;
  pendingByKey?: ReadonlyMap<string, PendingActionInfo>;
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
  createdAt?: string;
  body?: string;
}

// eslint-disable-next-line no-control-regex
const RAW_CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const ENCODED_CONTROL_CHAR = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;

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

function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  if (RAW_CONTROL_CHAR.test(raw) || ENCODED_CONTROL_CHAR.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\\") || !/^https:\/\/[^/\\]/i.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== "https:" ||
      url.hostname === "" ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function buildSubmitItemUrl(submitUrl: unknown, slug: string): string | null {
  if (slug === "") {
    return null;
  }
  const validated = safeHttpsUrl(submitUrl);
  if (validated === null) {
    return null;
  }
  const url = new URL(validated);
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    return null;
  }
  return `${url.origin}/#${encodeURIComponent(slug)}`;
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

function collectFailures(scout: ScoutSummaryResponse): FeedRecord[] {
  const seen = new Set<string>();
  const collected: FeedRecord[] = [];
  const candidates: FeedRecord[] = [
    ...scout.in_flight,
    ...scout.inbox.flatMap((group) => group.items),
  ];
  for (const item of candidates) {
    const failure = item["failure"];
    if (!isPlainObject(failure)) {
      continue;
    }
    const slug = itemSlug(item);
    const key = itemKey(item);
    const dedupId = slug !== "" ? `slug:${slug}` : key !== "" ? `key:${key}` : undefined;
    if (dedupId !== undefined) {
      if (seen.has(dedupId)) {
        continue;
      }
      seen.add(dedupId);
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
      if (entry !== "") {
        comments.push({ body: entry });
      }
      continue;
    }
    if (!isPlainObject(entry)) {
      continue;
    }
    const rawUser = entry["user"];
    const userLogin =
      typeof rawUser === "string"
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
    const body = typeof entry["body"] === "string" ? entry["body"] : undefined;
    const state = stringField(entry, "state");
    const path = stringField(entry, "path");
    const createdAt = stringField(entry, "created_at");
    if (body !== undefined || author !== undefined || state !== undefined || path !== undefined) {
      comments.push({
        ...(author !== undefined ? { author } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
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

export function ActivityFeed({ scout, hash, pendingKeys, pendingByKey }: ActivityFeedProps) {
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

  const effectiveHash = hash !== undefined && hash !== "" ? hash : windowHash;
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
    if (element !== null && container.contains(element)) {
      setHighlightedSlug(targetSlug);
      if (typeof element.scrollIntoView === "function") {
        element.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    } else {
      setHighlightedSlug("");
    }
  }, [targetSlug, scout]);

  const failures = collectFailures(scout);
  const waitingGroup = scout.inbox.find((group) => group.id === "waiting");
  const waitingItems = sortWaitingItems(waitingGroup?.items ?? []);
  const readyGroup = scout.inbox.find((group) => group.id === "ready");
  const readyItems = readyGroup?.items ?? [];
  const briefingsGroup = scout.inbox.find((group) => group.id === "briefings");
  const briefingItems = sortBriefingItems(briefingsGroup?.items ?? []);
  const recentActions = scout.log.actions.slice(-10).reverse();
  const recentRuns = scout.log.runs.slice(-10).reverse();

  const isAllEmpty =
    failures.length === 0 &&
    waitingItems.length === 0 &&
    readyItems.length === 0 &&
    briefingItems.length === 0 &&
    recentActions.length === 0 &&
    recentRuns.length === 0;

  if (isAllEmpty) {
    return (
      <div ref={containerRef} className="activity-feed">
        <div className="card feed-empty">
          <p className="feed-empty-text">Nothing needs you</p>
        </div>
      </div>
    );
  }

  const claimedIds = new Set<string>();
  const claimDomId = (slug: string): string | undefined => {
    if (slug === "" || claimedIds.has(slug)) {
      return undefined;
    }
    claimedIds.add(slug);
    return slug;
  };

  const isPending = (key: string): boolean => {
    if (key === "") {
      return false;
    }
    return Boolean(pendingKeys?.has(key) || pendingByKey?.has(key));
  };

  return (
    <div ref={containerRef} className="activity-feed">
      {failures.length > 0 ? (
        <section className="feed-section feed-section--failure" aria-labelledby="section-failures">
          <h2 id="section-failures" className="feed-section-title feed-section-title--failure">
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
              const fix = stringField(failure, "fix_action") ?? stringField(failure, "fix");
              const needsWorkerAction = fix !== undefined && fix !== "none";
              const workerUrl = needsWorkerAction
                ? buildSubmitItemUrl(scout.submit_url, slug)
                : null;

              return (
                <article
                  key={slug || key || `failure-${idx}`}
                  id={domId}
                  className={`card feed-card feed-card--failure${highlighted ? " feed-card--highlighted" : ""}`}
                >
                  <div className="feed-card-header">
                    <div>
                      <h3 className="feed-card-title">{itemTitle(item)}</h3>
                      <ItemMeta repo={itemRepo(item)} itemKeyValue={key} />
                    </div>
                    <div className="feed-badges">
                      {fix !== undefined ? (
                        <span className="badge badge--failure">Fix: {fix}</span>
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
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {waitingItems.length > 0 ? (
        <section className="feed-section" aria-labelledby="section-waiting">
          <h2 id="section-waiting" className="feed-section-title">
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
                  {since !== undefined ? <p className="feed-meta">Waiting since {since}</p> : null}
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
                          comment.createdAt !== undefined ? (
                            <div className="feed-comment-meta">
                              {comment.author !== undefined ? (
                                <strong>{comment.author}</strong>
                              ) : null}
                              {comment.state !== undefined ? <span>{comment.state}</span> : null}
                              {comment.path !== undefined ? <code>{comment.path}</code> : null}
                              {comment.createdAt !== undefined ? (
                                <span>{comment.createdAt}</span>
                              ) : null}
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
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {readyItems.length > 0 ? (
        <section className="feed-section" aria-labelledby="section-ready">
          <h2 id="section-ready" className="feed-section-title">
            Ready to send
          </h2>
          <div className="feed-list">
            {readyItems.map((item, idx) => {
              const slug = itemSlug(item);
              const key = itemKey(item);
              const domId = claimDomId(slug);
              const highlighted = domId !== undefined && highlightedSlug === domId;
              const lines = extractLines(item);
              const workerUrl = buildSubmitItemUrl(scout.submit_url, slug);

              return (
                <article
                  key={slug || key || `ready-${idx}`}
                  id={domId}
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
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {briefingItems.length > 0 ? (
        <section className="feed-section" aria-labelledby="section-briefings">
          <h2 id="section-briefings" className="feed-section-title">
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
        <section className="feed-section" aria-labelledby="section-recent">
          <h2 id="section-recent" className="feed-section-title">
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
    </div>
  );
}
