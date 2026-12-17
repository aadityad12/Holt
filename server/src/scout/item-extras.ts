/**
 * Files beside an item in the synced data copy. `dashboard.json` already carries
 * most of them for a ready item; this fills anything the file has and the item
 * does not, so a screen can still show the diff, the pull request text, and the
 * drafted reply.
 */
import { lstat, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { isValidScoutSlug, type InboxItem } from "@holt/shared";
import { readBoundedFile } from "./dashboard-file.js";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const FOLLOWUP_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PATCH_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;

export interface BriefingExtras {
  patch?: string;
  pr?: Record<string, unknown>;
  post?: string;
  followup?: Record<string, unknown>;
  summary?: string;
  risks?: string | string[];
}

export interface PublicBits {
  featured: boolean;
  summary: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strings and finite numbers only, so a nested payload cannot be served. */
function scalarList(value: unknown): (string | number)[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (entry): entry is string | number =>
      typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry)),
  );
}

/** A risk line, or a list of them. Anything nested is dropped. */
function risksValue(value: unknown): string | string[] | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.every((line) => typeof line === "string")) {
    return value;
  }
  return undefined;
}

async function readText(path: string, name: string): Promise<string | undefined> {
  const read = await readBoundedFile(path, MAX_FILE_BYTES, name);
  return read.state === "ok" ? read.text : undefined;
}

function prFields(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const pr: Record<string, unknown> = {};
  for (const key of ["title", "body", "disclosure", "branch", "base"] as const) {
    const value = raw[key];
    if (typeof value === "string") {
      pr[key] = value;
    }
  }
  if (typeof raw["signoff"] === "boolean") {
    pr["signoff"] = raw["signoff"];
  }
  return Object.keys(pr).length > 0 ? pr : undefined;
}

async function readFollowup(folder: string): Promise<Record<string, unknown> | undefined> {
  const dir = join(folder, "followups");
  let info;
  try {
    info = await lstat(dir);
  } catch {
    return undefined;
  }
  if (!info.isDirectory()) {
    return undefined;
  }
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && FOLLOWUP_DATE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const latest = names.at(-1);
  if (latest === undefined) {
    return undefined;
  }
  const day = join(dir, latest);
  const text = await readText(join(day, "followup.json"), "followup.json");
  if (text === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const followup: Record<string, unknown> = {};
  if (typeof parsed["kind"] === "string") {
    followup["kind"] = parsed["kind"];
  }
  if (typeof parsed["reply"] === "string") {
    followup["reply"] = parsed["reply"];
  }
  if (Array.isArray(parsed["talking_points"])) {
    followup["talking_points"] = parsed["talking_points"].filter(
      (line) => typeof line === "string",
    );
  }
  if (Array.isArray(parsed["comments_addressed"])) {
    followup["comments_addressed"] = scalarList(parsed["comments_addressed"]);
  }
  const patchName = parsed["patch"];
  if (typeof patchName === "string" && PATCH_NAME.test(patchName)) {
    const patch = await readText(join(day, patchName), patchName);
    if (patch !== undefined) {
      followup["patch"] = patch;
    }
  }
  return Object.keys(followup).length > 0 ? followup : undefined;
}

/** Reads the item's folder. A missing folder, a link, or a bad file is skipped. */
export async function readBriefingExtras(root: string, slug: string): Promise<BriefingExtras> {
  if (!isValidScoutSlug(slug) || slug.includes(sep)) {
    return {};
  }
  // `briefings/` itself must be a real directory. lstat of a child would follow a link here.
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch {
    return {};
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return {};
  }
  const folder = join(root, slug);
  if (folder !== `${root}${sep}${slug}`) {
    return {};
  }
  let info;
  try {
    info = await lstat(folder);
  } catch {
    return {};
  }
  if (!info.isDirectory()) {
    return {};
  }
  const extras: BriefingExtras = {};
  const patch = await readText(join(folder, "draft.patch"), "draft.patch");
  if (patch !== undefined) {
    extras.patch = patch;
  }
  const prText = await readText(join(folder, "pr.json"), "pr.json");
  if (prText !== undefined) {
    try {
      const pr = prFields(JSON.parse(prText) as unknown);
      if (pr !== undefined) {
        extras.pr = pr;
      }
    } catch {
      // A broken pr.json leaves the dashboard's copy, if it has one.
    }
  }
  const post = await readText(join(folder, "post.md"), "post.md");
  if (post !== undefined) {
    extras.post = post;
  }
  const briefingText = await readText(join(folder, "briefing.json"), "briefing.json");
  if (briefingText !== undefined) {
    try {
      const briefing = JSON.parse(briefingText) as unknown;
      if (isRecord(briefing)) {
        if (typeof briefing["summary"] === "string") {
          extras.summary = briefing["summary"];
        }
        const risks = risksValue(briefing["risks"]);
        if (risks !== undefined) {
          extras.risks = risks;
        }
      }
    } catch {
      // The dashboard item still has its briefing.
    }
  }
  const followup = await readFollowup(folder);
  if (followup !== undefined) {
    extras.followup = followup;
  }
  return extras;
}

function blank(value: unknown): boolean {
  return value === undefined || value === "";
}

function mergeRecord(
  current: unknown,
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (extra === undefined) {
    return isRecord(current) ? current : undefined;
  }
  const base = isRecord(current) ? current : {};
  const merged = { ...extra };
  for (const [key, value] of Object.entries(base)) {
    if (!blank(value)) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Fills empty item fields from the briefing folder, then records featured
 * status and the public impact line when the portfolio has this pull request.
 */
export function mergeScoutItem(
  item: InboxItem,
  extras: BriefingExtras,
  pub?: PublicBits,
): InboxItem {
  const next: InboxItem = { ...item };
  if (blank(next["patch"]) && extras.patch !== undefined) {
    next["patch"] = extras.patch;
  }
  if (blank(next["post"]) && extras.post !== undefined) {
    next["post"] = extras.post;
  }
  const pr = mergeRecord(next["pr"], extras.pr);
  if (pr !== undefined) {
    next["pr"] = pr;
  }
  const followup = mergeRecord(next["followup"], extras.followup);
  if (followup !== undefined) {
    next["followup"] = followup;
  }
  if (extras.summary !== undefined || extras.risks !== undefined) {
    const briefing = isRecord(next["briefing"]) ? { ...next["briefing"] } : {};
    if (briefing["summary"] === undefined && extras.summary !== undefined) {
      briefing["summary"] = extras.summary;
    }
    if (briefing["risks"] === undefined && extras.risks !== undefined) {
      briefing["risks"] = extras.risks;
    }
    next["briefing"] = briefing;
  }
  if (pub !== undefined) {
    next["featured"] = pub.featured;
    next["public_summary"] = pub.summary;
  }
  return next;
}
