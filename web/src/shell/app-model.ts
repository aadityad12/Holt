/**
 * Single source of truth for Holt's apps, navigation routes, and chat ownership.
 *
 * Every chat belongs to exactly one app ("chat" or "scout") so chats never appear in two
 * sidebars or unexpectedly teleport the user between apps.
 */
import type { SessionDto } from "@holt/shared";
import { repoOfSession } from "../scout/repos.js";

export type HoltApp = "chat" | "scout" | "inbox" | "applier" | "arena" | "system";

export type ChatOwnerSession = Pick<SessionDto, "key" | "repo" | "project" | "mode">;

/**
 * Which app owns a chat session:
 * - Started from a Scout pick or linked to a PR (`key !== null`): Scout
 * - External/OSS repository contribution (`repo !== null` and not an `"own"` repo): Scout
 * - General chat, folder chat, terminal, or own repository (`mode === "own"`): Chat
 */
export function chatApp(session: ChatOwnerSession): "chat" | "scout" {
  if (session.key !== null) return "scout";
  const repo = repoOfSession(session);
  if (repo !== null && session.mode !== "own") return "scout";
  return "chat";
}

/** Whether a chat session has a repository and should show the side-by-side code workspace. */
export function hasCodeWorkspace(session: Pick<SessionDto, "key" | "repo" | "project">): boolean {
  return repoOfSession(session) !== null;
}

const isUnder = (pathname: string, prefix: string): boolean =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

/**
 * Which top-level app is active for the current URL (and loaded chat session, if on a chat route).
 * While a chat session is still loading (`session === undefined`), defaults to `"chat"` instead of
 * prematurely switching to Scout.
 */
export function appOf(pathname: string, session?: ChatOwnerSession | null): HoltApp {
  if (isUnder(pathname, "/picks")) return "scout";
  if (isUnder(pathname, "/inbox")) return "inbox";
  if (isUnder(pathname, "/applier")) return "applier";
  if (isUnder(pathname, "/arena")) return "arena";
  if (
    isUnder(pathname, "/usage") ||
    isUnder(pathname, "/providers") ||
    isUnder(pathname, "/devices") ||
    isUnder(pathname, "/evaluations") ||
    isUnder(pathname, "/history") ||
    isUnder(pathname, "/dashboard") ||
    isUnder(pathname, "/audit")
  ) {
    return "system";
  }
  if (/^\/work\/holt-[0-9a-f]{8}\/chat\/?$/.test(pathname) && session != null) {
    return chatApp(session);
  }
  return "chat";
}

export const APP_LABELS: Record<HoltApp, string> = {
  chat: "Chat",
  scout: "Scout",
  inbox: "Inbox",
  applier: "Applier",
  arena: "Arena",
  system: "System",
};

export interface SystemPageEntry {
  to: string;
  label: string;
  external?: boolean;
}

export const SYSTEM_PAGES: readonly SystemPageEntry[] = [
  { to: "/usage", label: "Cost" },
  { to: "/usage/limits", label: "Limits" },
  { to: "/providers", label: "Providers" },
  { to: "/devices", label: "Devices" },
  { to: "/evaluations", label: "Evaluations" },
  { to: "/history", label: "History" },
  { to: "/dashboard", label: "Activity" },
  { to: "/audit", label: "Audit", external: true },
];
