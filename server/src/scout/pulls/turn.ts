/**
 * Whose turn a sent pull request is. One pure function over what GitHub was read to say.
 * docs/operations.md ("Whose turn it is") has the same rule in plain words: change both.
 */
import type { PullMessage, PullTurn } from "@holt/shared";

export interface TurnFacts {
  draft: boolean;
  /** GitHub says that it cannot be merged into its base branch as it is. */
  conflict: boolean;
  /** The base branch. */
  base: string;
  /** The repository belongs to the owner, so nobody else has to merge it. */
  own: boolean;
  /** The names of the checks that failed on the newest commit, and how many still run. */
  failing: readonly string[];
  running: number;
  messages: readonly Pick<PullMessage, "by" | "who" | "at" | "verdict">[];
  /** When the owner's newest commit on it was made. */
  committedAt: string | null;
  /** When the owner said that nothing written until then needs an answer. */
  settledAt: string | null;
}

export interface Turn {
  turn: Exclude<PullTurn, "unknown">;
  reason: string;
  since: string | null;
  /** The turn is somebody's message, and not the state of the code. */
  asked: boolean;
}

const ms = (at: string | null): number => (at === null ? -Infinity : Date.parse(at));
const name = (by: string | null): string => (by === null ? "Somebody" : `@${by}`);
const NAMED = 3;

export function turnOf(facts: TurnFacts): Turn {
  const state = (turn: Turn["turn"], reason: string): Turn => ({
    turn,
    reason,
    since: null,
    asked: false,
  });
  // Whatever the owner did last answers everything before it. What bots say is never a question.
  const answered = Math.max(
    ms(facts.committedAt),
    ms(facts.settledAt),
    ...facts.messages.filter(({ who }) => who === "you").map(({ at }) => ms(at)),
  );
  const people = facts.messages.filter(({ who }) => who === "person");
  const approvals = people.filter(({ verdict }) => verdict === "approved");
  const asks = people.filter(
    ({ by, at, verdict }) =>
      verdict !== "approved" &&
      verdict !== "dismissed" &&
      ms(at) > answered &&
      // An approval takes back what the same person wrote before it.
      !approvals.some((approval) => by !== null && approval.by === by && ms(approval.at) > ms(at)),
  );
  if (facts.draft) {
    const notes: string[] = [];
    if (asks.length > 0) {
      const change = asks.findLast(({ verdict }) => verdict === "changes");
      const { by } = change ?? asks.reduce((a, b) => (ms(b.at) >= ms(a.at) ? b : a));
      notes.push(
        change === undefined ? `${name(by)} wrote to you` : `${name(by)} asked for changes`,
      );
    }
    if (facts.failing.length > 0) {
      const shown = facts.failing.slice(0, NAMED).join(", ");
      const more = facts.failing.length - NAMED;
      notes.push(
        `${facts.failing.length === 1 ? "a check" : `${facts.failing.length} checks`} failed: ${shown}${more > 0 ? ` and ${more} more` : ""}`,
      );
    }
    const detail = notes.length === 0 ? "" : ` (${notes.join("; ")})`;
    return {
      turn: "you",
      reason: `It is still a draft${detail}. Mark it as ready on GitHub when you want a review.`,
      since: asks.length > 0 ? asks.reduce((a, b) => (ms(b.at) < ms(a.at) ? b : a)).at : null,
      asked: asks.length > 0,
    };
  }
  if (asks.length > 0) {
    const first = asks.reduce((a, b) => (ms(b.at) < ms(a.at) ? b : a));
    const change = asks.findLast(({ verdict }) => verdict === "changes");
    const { by } = change ?? asks.reduce((a, b) => (ms(b.at) >= ms(a.at) ? b : a));
    return {
      turn: "you",
      reason: change === undefined ? `${name(by)} wrote to you.` : `${name(by)} asked for changes.`,
      since: first.at,
      asked: true,
    };
  }
  if (facts.conflict) {
    return state("you", `It conflicts with ${facts.base} and has to be brought up to date.`);
  }
  if (facts.failing.length > 0) {
    const shown = facts.failing.slice(0, NAMED).join(", ");
    const more = facts.failing.length - NAMED;
    return state(
      "checks",
      `${facts.failing.length === 1 ? "A check" : `${facts.failing.length} checks`} failed: ${shown}${more > 0 ? ` and ${more} more` : ""}.`,
    );
  }
  if (facts.running > 0) return state("maintainer", "The checks are still running.");
  if (facts.own) return state("you", "It is your own project. Merge it when you are ready.");
  const approval = approvals.at(-1);
  if (approval !== undefined) {
    return state("maintainer", `${name(approval.by)} approved it. It waits to be merged.`);
  }
  return state(
    "maintainer",
    people.length > 0 ? "You answered. It waits for a maintainer." : "It waits for a first review.",
  );
}
