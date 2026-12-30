/** Scout's chats by the repository they work in. Which chats are Scout's: `shell/app-model.ts`. */
import { pullKeyParts, type ProjectDto, type PullDto, type SessionDto } from "@holt/shared";
import { inRail, isUnderWay, needsOwner } from "../components/SessionRow.js";
import { canonicalItemKey, sessionWorkPath } from "../pick-helpers.js";
import { chatApp } from "../shell/app-model.js";

export function repoOfSession(
  session: Pick<SessionDto, "key" | "repo" | "project">,
): string | null {
  return (
    session.repo ??
    session.project?.repo ??
    (session.key === null ? null : (pullKeyParts(session.key)?.repo ?? null))
  );
}

export const isScoutChat = (session: SessionDto): boolean => chatApp(session) === "scout";

export interface ScoutChat {
  id: string;
  to: string;
  title: string;
  /** Of the issue, when it began with one. */
  number: number | null;
  state: "waiting" | "active" | "ended";
  runningWork: boolean;
  /** Somebody waits for the owner on the pull request it led to. */
  replied: boolean;
}

export interface RepoGroup {
  repo: string;
  pinned: boolean;
  /** Its project, when there is one: a new chat can start in it at once. */
  projectId: string | null;
  chats: ScoutChat[];
}

const slot = (repo: string): string => repo.toLowerCase();

/** The pull requests a chat led to or was begun for. */
export function pullsOfSession(
  session: Pick<SessionDto, "id" | "key">,
  pulls: readonly PullDto[],
): PullDto[] {
  const key = session.key === null ? null : canonicalItemKey(session.key);
  return pulls.filter(
    (pull) =>
      pull.chats.includes(session.id) ||
      (key !== null && pull.item_key !== null && canonicalItemKey(pull.item_key) === key),
  );
}

/** The chat in which a pull request was worked on last, when it is still there. */
export function chatOfPull(pull: PullDto, sessions: readonly SessionDto[]): SessionDto | undefined {
  const linked = pull.chats.flatMap((id) => sessions.find((session) => session.id === id) ?? []);
  const key = pull.item_key === null ? null : canonicalItemKey(pull.item_key);
  const begun = sessions
    .filter(
      (session) => key !== null && session.key !== null && canonicalItemKey(session.key) === key,
    )
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  const all = [...linked, ...begun].filter(({ kind }) => kind === "chat");
  return all.find(isUnderWay) ?? all[0];
}

const RANK = { waiting: 0, active: 1, ended: 2 };

/** Pinned repositories first, in the order they were pinned; then those with the newest chats. */
export function groupByRepo({
  sessions,
  projects,
  pulls,
  pinned,
  titles,
}: {
  sessions: readonly SessionDto[];
  projects: readonly ProjectDto[];
  pulls: readonly PullDto[];
  pinned: readonly string[];
  titles: ReadonlyMap<string, string>;
}): RepoGroup[] {
  const groups = new Map<string, RepoGroup>();
  const groupOf = (repo: string): RepoGroup => {
    let group = groups.get(slot(repo));
    if (group === undefined) {
      group = { repo, pinned: false, projectId: null, chats: [] };
      groups.set(slot(repo), group);
    }
    return group;
  };
  for (const repo of pinned) groupOf(repo).pinned = true;
  for (const session of [...sessions].sort((a, b) => b.started_at.localeCompare(a.started_at))) {
    const repo = repoOfSession(session);
    if (repo === null || !isScoutChat(session) || !inRail(session)) continue;
    groupOf(repo).chats.push({
      id: session.id,
      to: sessionWorkPath(session),
      title:
        session.title ??
        (session.key === null
          ? "Chat"
          : (titles.get(canonicalItemKey(session.key)) ?? session.key)),
      number: session.key === null ? null : (pullKeyParts(session.key)?.number ?? null),
      state: !isUnderWay(session) ? "ended" : needsOwner(session) ? "waiting" : "active",
      runningWork: (session.work?.length ?? 0) > 0,
      replied: pullsOfSession(session, pulls).some(
        ({ state, turn }) => state === "open" && turn === "you",
      ),
    });
  }
  for (const project of projects) {
    if (project.repo === null) continue;
    // Chats in the owner's own repository are in Chat, so it has no empty place here.
    if (project.chat_mode === "own" && !groups.has(slot(project.repo))) continue;
    groupOf(project.repo).projectId = project.id;
  }
  for (const { chats } of groups.values()) chats.sort((a, b) => RANK[a.state] - RANK[b.state]);
  const all = [...groups.values()];
  return [
    ...all.filter((group) => group.pinned),
    ...all.filter((group) => !group.pinned && group.chats.length > 0),
    ...all.filter((group) => !group.pinned && group.chats.length === 0),
  ];
}

export function parsePins(found: unknown): string[] {
  return Array.isArray(found)
    ? found.filter((repo): repo is string => typeof repo === "string" && repo.includes("/"))
    : [];
}

export function togglePin(pins: readonly string[], repo: string): string[] {
  const others = pins.filter((pin) => slot(pin) !== slot(repo));
  return others.length === pins.length ? [...pins, repo] : others;
}
