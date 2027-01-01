/** What a pull request hands to a chat: words in the owner's name, which the owner still sends. */
import {
  isActiveSessionStatus,
  pullKeyParts,
  reviewRefSchema,
  type PullDto,
  type ReviewRef,
  type SessionDto,
} from "@holt/shared";
import type { NavigateFunction } from "react-router-dom";
import { fetchProjects, postProject } from "../api.js";

export interface Handoff {
  key: string;
  number: number;
  message: string;
  /** What a new chat for it is called. */
  title?: string | undefined;
  /** What GitHub shows of it, which goes along as a file. */
  material?: string | undefined;
  /** What the chat has to be allowed for it: to look only, or to do the work. */
  level?: "read" | "full" | undefined;
  /** What the chat reviews. Its folder is then a copy of the project at that commit. */
  review?: ReviewRef | undefined;
}

/** The one that led to a page, as the browser kept it. */
export function handoffOf(value: unknown): Handoff | null {
  if (typeof value !== "object" || value === null) return null;
  const { key, number, message, title, material, level, review } = value as Record<string, unknown>;
  if (typeof key !== "string" || typeof number !== "number" || typeof message !== "string") {
    return null;
  }
  return {
    key,
    number,
    message,
    title: typeof title === "string" ? title : undefined,
    material: typeof material === "string" ? material : undefined,
    level: level === "read" || level === "full" ? level : undefined,
    review: reviewRefSchema.safeParse(review).data,
  };
}

/** A file that goes along, in a form that can be kept with the draft. */
export interface TextFile {
  name: string;
  text: string;
}

export const fileOf = ({ number, material }: Handoff): TextFile | undefined =>
  material === undefined ? undefined : { name: `pull-request-${number}.txt`, text: material };

export const toFile = ({ name, text }: TextFile): File =>
  new File([text], name, { type: "text/plain" });

/** Whether a message can be sent to a chat now. A helper works for its own chat only. */
export function canGoOn(
  session: Pick<
    SessionDto,
    "kind" | "parent_id" | "status" | "paused" | "can_continue" | "folder_busy"
  >,
): boolean {
  return (
    session.kind === "chat" &&
    session.parent_id == null &&
    session.folder_busy !== true &&
    (session.paused != null ||
      isActiveSessionStatus(session.status) ||
      session.can_continue === true)
  );
}

/** Opens a new chat with it, in the project of the pull request, which is added first if need be. */
export async function startHandoff(
  { repo }: Pick<PullDto, "repo">,
  handoff: Handoff,
  navigate: NavigateFunction,
): Promise<void> {
  const { pathname } = window.location;
  const project =
    (await fetchProjects()).find((known) => known.repo?.toLowerCase() === repo.toLowerCase()) ??
    (await postProject({ repo }));
  // A clone takes minutes, and the owner may be somewhere else by now.
  if (window.location.pathname !== pathname) return;
  navigate(`/new?project=${encodeURIComponent(project.id)}`, {
    state: { prefillMessage: handoff.message, pull: handoff },
  });
}

/** What a chat needs to review it as it is on GitHub now. */
export async function reviewHandoff(key: string): Promise<Handoff> {
  const number = pullKeyParts(key)?.number ?? 0;
  const { fetchPullReview } = await import("../api/pulls.js");
  return { key, number, level: "read", ...(await fetchPullReview(key)) };
}
