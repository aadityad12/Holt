import {
  isActiveSessionStatus,
  isSafeIssueKey,
  isValidScoutSlug,
  resolveProjectMode,
  type InboxItem,
  type PickAvailability,
  type PendingActionDto,
  type SessionDto,
  type SessionMode,
  type SessionProviderDto,
  type SessionsResponse,
} from "@holt/shared";
import { isIdle } from "./components/session-status.js";
import { classifyHref } from "./components/SafeMarkdown.js";

export const PICK_GROUP_IDS = ["ready", "pairing", "briefings", "snoozed"] as const;
export type PickGroupId = (typeof PICK_GROUP_IDS)[number];

const PICK_GROUP_LABELS: Readonly<Record<PickGroupId, string>> = {
  ready: "Ready",
  pairing: "Pairing",
  briefings: "Briefings",
  snoozed: "Snoozed",
};

export const LATER_SKIP_STATUSES: ReadonlySet<string> = new Set(["suggested", "ready", "approved"]);
export const WORK_STATUSES: ReadonlySet<string> = new Set([
  "suggested",
  "ready",
  "approved",
  "claimed",
]);

type ItemRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is ItemRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonical issue key for comparisons: case-insensitive and without leading
 * zeros on the issue number (matching the server's `canonicalItemKey`).
 */
export function canonicalItemKey(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replace(/#0+(?=[0-9])/, "#");
}

export function stringField(record: ItemRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function scalarField(record: ItemRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value === "string" && value !== "") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

export function itemHeadline(item: InboxItem): string {
  return (
    stringField(item, "headline") ??
    stringField(item, "title") ??
    stringField(item, "pr_title") ??
    item.key ??
    item.slug ??
    "Untitled item"
  );
}

export function itemRepo(item: InboxItem): string | undefined {
  return stringField(item, "repo");
}

export function itemStatus(item: InboxItem): string {
  return stringField(item, "status") ?? "";
}

/**
 * Resolves the project's mode using the server's rules: when `briefing` is
 * present, only `briefing.mode` is consulted (absent -> `draft`, any
 * non-string including `null` -> unrecognized). Top-level `item.mode` is used
 * only when no `briefing` object is present.
 */
export function modeFromItem(item: InboxItem): SessionMode | undefined {
  const briefing = item["briefing"];
  if (isPlainObject(briefing)) {
    if (!("mode" in briefing) || briefing["mode"] === undefined) {
      return "draft";
    }
    if (typeof briefing["mode"] !== "string") {
      return undefined;
    }
    const fromBriefing = resolveProjectMode(briefing["mode"]);
    return fromBriefing.ok ? fromBriefing.mode : undefined;
  }
  const top = resolveProjectMode(item["mode"]);
  return top.ok ? top.mode : undefined;
}

export function modeBadgeLabel(mode: SessionMode): string {
  return mode;
}

export function canLaterOrSkip(status: string): boolean {
  return LATER_SKIP_STATUSES.has(status);
}

export function canWorkOn(status: string): boolean {
  return WORK_STATUSES.has(status);
}

export function canStartWork(
  status: string,
  mode: SessionMode | undefined,
  enabledActions: readonly string[] | undefined,
): boolean {
  if (mode === undefined || !canWorkOn(status)) {
    return false;
  }
  return status === "claimed" || actionAllowed("pair", enabledActions);
}

export function laterButtonLabel(snoozeDays: number): string {
  return `Later (${snoozeDays} ${snoozeDays === 1 ? "day" : "days"})`;
}

export function workButtonLabel(mode: SessionMode): string {
  return mode === "draft" ? "Work on it" : "Work on it with me";
}

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export function snoozedUntilLabel(raw: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/.test(raw) ? Date.parse(raw.slice(0, 10)) : Number.NaN;
  return `Snoozed until ${Number.isNaN(day) ? raw : DAY.format(day)}`;
}

export function modeSessionNote(mode: SessionMode): string | undefined {
  if (mode === "pair") {
    return "You write every post. The agent starts when you open its chat.";
  }
  if (mode === "own") {
    return "This project bans AI-written code, so the agent does not write code.";
  }
  return undefined;
}

export function claimedSessionNote(status: string): string | undefined {
  if (status === "claimed") {
    return "This item is already claimed on GitHub, so Holt opens the session without sending a pair action.";
  }
  return undefined;
}

export function actionAllowed(
  action: string,
  enabledActions: readonly string[] | undefined,
): boolean {
  if (enabledActions === undefined) {
    return false;
  }
  return enabledActions.includes(action);
}

/** `submitUrl` must be an exact https origin, as the server config requires. */
export function buildSubmitItemUrl(submitUrl: unknown, slug: string): string | null {
  if (typeof submitUrl !== "string" || !isValidScoutSlug(slug)) {
    return null;
  }
  try {
    const url = new URL(submitUrl);
    if (url.protocol !== "https:" || url.origin !== submitUrl) {
      return null;
    }
    return `${url.origin}/#${encodeURIComponent(slug)}`;
  } catch {
    return null;
  }
}

/** The host a link from `buildSubmitItemUrl` leads to, to name it by. */
export function linkHost(url: string): string {
  return new URL(url).host;
}

export function safeGithubRunUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const classified = classifyHref(raw);
  if (classified.kind !== "external") {
    return null;
  }
  try {
    const url = new URL(classified.href);
    if (url.hostname !== "github.com") {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function formatStartedAgo(dispatchedAt: string, nowMs = Date.now()): string {
  const sinceMs = Date.parse(dispatchedAt);
  if (Number.isNaN(sinceMs)) {
    return `started ${dispatchedAt}`;
  }
  const minutes = Math.floor((nowMs - sinceMs) / 60_000);
  if (minutes < 1) {
    return "started just now";
  }
  if (minutes < 60) {
    return `started ${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `started ${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  const days = Math.floor(hours / 24);
  return `started ${days} day${days === 1 ? "" : "s"} ago`;
}

export function waitingForGithubLabel(action: PendingActionDto, nowMs?: number): string {
  return `Waiting for GitHub (act: ${action.action}, ${formatStartedAgo(action.dispatched_at, nowMs)})`;
}

export interface PendingState {
  kind: "running";
  action: PendingActionDto;
}

export interface FailedPendingState {
  kind: "failed";
  action: PendingActionDto;
}

export type ItemPendingState = PendingState | FailedPendingState;

/** Newest pending row per key wins; unfinished blocks; else the newest finished failure. */
export function pendingStateForKey(
  key: string,
  pending: readonly PendingActionDto[],
): ItemPendingState | undefined {
  const target = key === "" ? "" : canonicalItemKey(key);
  if (target === "") {
    return undefined;
  }
  let newestFinished: PendingActionDto | undefined;
  for (const entry of pending) {
    if (canonicalItemKey(entry.key) !== target) {
      continue;
    }
    if (entry.status === "dispatched" || entry.status === "running") {
      return { kind: "running", action: entry };
    }
    newestFinished ??= entry;
  }
  if (
    newestFinished !== undefined &&
    (newestFinished.status === "failed" || newestFinished.status === "timed_out")
  ) {
    return { kind: "failed", action: newestFinished };
  }
  return undefined;
}

/** Headlines of the scout's items by canonical key, so a session shows what it is about. */
export function headlinesByKey(
  inbox: readonly { items: readonly InboxItem[] }[],
): ReadonlyMap<string, string> {
  return new Map(
    inbox.flatMap(({ items }) =>
      items
        .filter((item) => item.key !== "")
        .map((item) => [canonicalItemKey(item.key), itemHeadline(item)] as const),
    ),
  );
}

/** The session of an item to go on with: an active one, else a chat that is paused or idle. */
export function activeSessionForKey(
  key: string,
  slug: string,
  sessions: readonly SessionDto[],
): SessionDto | undefined {
  const targetKey = key === "" ? "" : canonicalItemKey(key);
  const targetSlug = slug.toLowerCase();
  const ofItem = sessions.filter(
    (session) =>
      (targetKey !== "" && session.key !== null && canonicalItemKey(session.key) === targetKey) ||
      (targetSlug !== "" && session.slug?.toLowerCase() === targetSlug),
  );
  return (
    ofItem.find((session) => isActiveSessionStatus(session.status)) ??
    ofItem.find((session) => session.paused != null || isIdle(session))
  );
}

export function providerSupportsMode(provider: SessionProviderDto, mode: SessionMode): boolean {
  if (provider.modes !== undefined) {
    return provider.modes.includes(mode);
  }
  if (mode === "draft") {
    return true;
  }
  if (mode === "pair") {
    return !provider.problems.some((problem) => problem.includes("cannot run pair sessions"));
  }
  return (
    provider.supports_read_only &&
    !provider.problems.some((problem) => problem.includes("cannot run own sessions"))
  );
}

export function pickProvider(
  mode: SessionMode,
  providers: readonly SessionProviderDto[],
): SessionProviderDto | undefined {
  return providers.find((provider) => providerSupportsMode(provider, mode));
}

/**
 * The provider a new chat of this mode starts on: the one the owner chose last
 * (`preferred`) when it may run it, else the first that may. An own chat never
 * follows the choice: Codex is not offered for the owner's own code.
 */
export function pickChatProvider(
  mode: SessionMode,
  providers: readonly SessionProviderDto[],
  preferred?: string,
): SessionProviderDto | undefined {
  const able = providers.filter(
    (provider) => provider.chat === true && providerSupportsMode(provider, mode),
  );
  return (mode === "own" ? undefined : able.find((p) => p.name === preferred)) ?? able[0];
}

/** Builds a safe GitHub issue URL from an `owner/repo#number` key, or null. */
export function githubIssueUrl(key: string): string | null {
  if (!isSafeIssueKey(key)) {
    return null;
  }
  const hash = key.indexOf("#");
  const repo = key.slice(0, hash);
  const num = key.slice(hash + 1);
  return `https://github.com/${repo}/issues/${num}`;
}

/** Where a session opens: the chat view for a chat session, else the terminal view. */
export function sessionWorkPath(session: {
  id: string;
  kind?: "terminal" | "chat" | undefined;
}): string {
  const base = `/work/${encodeURIComponent(session.id)}`;
  return session.kind === "chat" ? `${base}/chat` : base;
}

export function unavailableProviderNote(
  mode: SessionMode,
  sessions: SessionsResponse | null,
  sessionsError = false,
): string | undefined {
  if (sessions === null) {
    return sessionsError ? "Session providers could not be loaded." : "Checking session providers…";
  }
  if (pickProvider(mode, sessions.providers) !== undefined) {
    return undefined;
  }
  if (sessions.providers.length === 0) {
    return "No agent provider is configured.";
  }
  if (mode === "own") {
    return "No configured provider supports read-only own sessions.";
  }
  return `No configured provider is eligible for ${mode} sessions.`;
}

export interface BriefingSection {
  title: string;
  markdown: string;
}

function markdownField(record: ItemRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stringOrListMarkdown(raw: unknown, ordered: boolean): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const lines: string[] = [];
  const add = (text: string): void => {
    const numbered = /^\s*\d+[.)]\s/.test(text);
    lines.push(!ordered ? `- ${text}` : numbered ? text : `${lines.length + 1}. ${text}`);
  };
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim() !== "") {
      add(entry);
      continue;
    }
    if (isPlainObject(entry)) {
      const text =
        markdownField(entry, "text") ??
        markdownField(entry, "step") ??
        markdownField(entry, "body");
      if (text !== undefined) {
        add(text);
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Sections to render from a scout briefing object. */
export function briefingSections(briefing: unknown): BriefingSection[] {
  if (!isPlainObject(briefing)) {
    return [];
  }
  const sections: BriefingSection[] = [];
  const fields: readonly { key: string; title: string; list?: "steps" | "points" }[] = [
    { key: "summary", title: "Summary" },
    { key: "why", title: "Why" },
    { key: "walkthrough", title: "Walkthrough", list: "steps" },
    { key: "plan", title: "Plan", list: "steps" },
    { key: "plan_steps", title: "Plan", list: "steps" },
    { key: "risks", title: "Risks", list: "points" },
  ];
  const seenTitles = new Set<string>();
  for (const { key, title, list } of fields) {
    if (seenTitles.has(title)) {
      continue;
    }
    const markdown =
      list === undefined
        ? markdownField(briefing, key)
        : stringOrListMarkdown(briefing[key], list === "steps");
    if (markdown !== undefined) {
      sections.push({ title, markdown });
      seenTitles.add(title);
    }
  }
  return sections;
}

export interface PickGroup {
  id: PickGroupId;
  label: string;
  items: InboxItem[];
}

function itemIdentityKeys(item: InboxItem): string[] {
  const keys: string[] = [];
  if (item.slug !== "") {
    keys.push(`slug:${item.slug.toLowerCase()}`);
  }
  if (item.key !== "") {
    keys.push(`key:${canonicalItemKey(item.key)}`);
  }
  return keys;
}

/**
 * Collects pick groups in priority order (`ready`, `pairing`, `briefings`,
 * `snoozed`), deduplicating repeated items so the highest-priority group wins.
 */
export function collectPickGroups(
  inbox: readonly { id: string; label?: string; items: readonly InboxItem[] }[],
): PickGroup[] {
  const seen = new Set<string>();
  const groups: PickGroup[] = [];
  for (const groupId of PICK_GROUP_IDS) {
    const group = inbox.find((entry) => entry.id === groupId);
    if (group === undefined) {
      continue;
    }
    const items: InboxItem[] = [];
    for (const item of group.items) {
      const ids = itemIdentityKeys(item);
      if (ids.some((id) => seen.has(id))) {
        continue;
      }
      for (const id of ids) {
        seen.add(id);
      }
      items.push(item);
    }
    if (items.length > 0) {
      const label =
        typeof group.label === "string" && group.label.trim() !== ""
          ? group.label
          : PICK_GROUP_LABELS[groupId];
      groups.push({ id: groupId, label, items });
    }
  }
  return groups;
}

/** The picks whose issue is closed or somebody else's, apart from the ones still worth a look. */
export function splitTaken(
  groups: readonly PickGroup[],
  availability: ReadonlyMap<string, PickAvailability>,
): { groups: PickGroup[]; taken: InboxItem[] } {
  const isTaken = (item: InboxItem): boolean =>
    item.key !== "" && availability.get(canonicalItemKey(item.key))?.state === "taken";
  return {
    groups: groups
      .map((group) => ({ ...group, items: group.items.filter((item) => !isTaken(item)) }))
      .filter((group) => group.items.length > 0),
    taken: groups.flatMap((group) => group.items.filter(isTaken)),
  };
}

export function collectPickItems(
  inbox: readonly { id: string; label?: string; items: readonly InboxItem[] }[],
): InboxItem[] {
  return collectPickGroups(inbox).flatMap((group) => group.items);
}
