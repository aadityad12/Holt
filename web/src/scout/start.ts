/** Starts the chat of a pick, and reads what was typed or pasted to start one. */
import {
  isProjectRepo,
  pullKeyParts,
  type ChatModelsResponse,
  type PickAvailability,
  type SessionMode,
  type SessionsResponse,
} from "@holt/shared";
import { ApiResponseError, fetchSessions, postSession, UnauthorizedError } from "../api.js";
import { activeSessionForKey, pickChatProvider, sessionWorkPath } from "../pick-helpers.js";
import { refusedAvailability } from "../use-availability.js";

/** A repository on GitHub, and what in it the text names, if anything. */
export interface Target {
  repo: string;
  about: {
    key: string;
    /** Issues and pull requests count together, so a number alone does not say which it is. */
    kind: "issue" | "pull" | "unknown";
  } | null;
}

/** What a link, `owner/repo` or `owner/repo#12` names; null for all other text. */
export function targetOf(text: string): Target | null {
  const typed = text.trim();
  const link =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s?#]+\/[^/\s?#]+)(?:\/(issues|pull)\/([1-9]\d{0,8}))?(?:[/?#]\S*)?$/i.exec(
      typed,
    );
  if (link !== null) {
    const repo = link[1]!.replace(/\.git$/i, "");
    if (!isProjectRepo(repo)) return null;
    if (link[3] === undefined) return { repo, about: null };
    const kind = link[2]!.toLowerCase() === "pull" ? "pull" : "issue";
    return { repo, about: { key: `${repo}#${link[3]}`, kind } };
  }
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/](\S+?)(?:\.git)?$/i.exec(typed);
  const name = ssh?.[1] ?? typed;
  const key = pullKeyParts(name);
  if (key !== undefined) return { repo: key.repo, about: { key: name, kind: "unknown" } };
  return isProjectRepo(name) ? { repo: name, about: null } : null;
}

/** The message a chat about an issue begins with. The owner reads and sends it. */
export function issueMessage(key: string): string {
  return `Read ${key} (https://github.com/${key.replace("#", "/issues/")}) and the code it is about. Tell me what causes it and how you would fix it before you change anything.`;
}

/** What a number is, asked of GitHub. Null when it could not be found out. */
export async function kindOf(key: string): Promise<"issue" | "pull" | null> {
  try {
    const { fetchIssue } = await import("../api/files.js");
    return (await fetchIssue(key)).is_pull ? "pull" : "issue";
  } catch (error) {
    const known = error instanceof ApiResponseError && error.status !== 404;
    if (known && !(error instanceof UnauthorizedError)) return null;
    throw error;
  }
}

export type StartOutcome =
  | { kind: "started"; path: string }
  /** Somebody may be on the issue already; the owner can start all the same. */
  | { kind: "refused"; reason: PickAvailability }
  | { kind: "failed"; message: string };

/** Opens the pick's chat, which is started when there is none. */
export async function startPick(
  key: string,
  {
    slug,
    mode,
    sessions,
    models,
    anyway = false,
  }: {
    slug: string;
    mode: SessionMode;
    sessions: SessionsResponse;
    models: ChatModelsResponse | null;
    anyway?: boolean;
  },
): Promise<StartOutcome> {
  const running = activeSessionForKey(key, slug, sessions.sessions);
  if (running !== undefined) return { kind: "started", path: sessionWorkPath(running) };
  const provider = pickChatProvider(mode, sessions.providers, models?.last_choice?.provider);
  if (provider === undefined) {
    return { kind: "failed", message: "No model that is set up can chat about this pick." };
  }
  try {
    const { session } = await postSession({
      key,
      provider: provider.name,
      kind: "chat",
      ...(anyway ? { start_anyway: true } : {}),
    });
    return { kind: "started", path: sessionWorkPath(session) };
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error;
    const reason = refusedAvailability(error);
    if (reason !== undefined) return { kind: "refused", reason };
    if (error instanceof ApiResponseError && error.status === 409) {
      const found = await fetchSessions().then(
        (latest) => activeSessionForKey(key, slug, latest.sessions),
        () => undefined,
      );
      if (found !== undefined) return { kind: "started", path: sessionWorkPath(found) };
    }
    return {
      kind: "failed",
      message:
        error instanceof ApiResponseError && error.detail
          ? error.detail
          : "The chat could not be started.",
    };
  }
}
