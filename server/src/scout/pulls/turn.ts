/**
 * Whose turn a sent pull request is, and what is still asked of its owner. Pure functions over
 * what GitHub was read to say. docs/operations.md ("Whose turn it is") has the same rule in plain
 * words: change both.
 */
import type { PullMessage, PullTurn } from "@holt/shared";

type Message = Pick<PullMessage, "id" | "by" | "who" | "at" | "verdict" | "body" | "code">;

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
  /** Oldest first. */
  messages: readonly Message[];
  /** Who is asked for a review now. GitHub takes a name off once that review is there. */
  waiting: readonly string[];
  /** When the owner's newest commit on it was made. */
  committedAt: string | null;
  /** When the owner said that nothing written until then needs an answer. */
  settledAt: string | null;
}

export interface Turn {
  turn: PullTurn;
  reason: string;
  since: string | null;
  /** There is something that the owner may say needs no answer. */
  asked: boolean;
}

const ms = (at: string | null): number => (at === null ? -Infinity : Date.parse(at));
const name = (by: string | null): string => (by === null ? "Somebody" : `@${by}`);
const same = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
const NAMED = 3;

/** Whether an approval of the same person came after it. */
function isApprovedSince(message: Message, all: readonly Message[]): boolean {
  return all.some(
    (later) =>
      later.verdict === "approved" && same(later.by, message.by) && ms(later.at) > ms(message.at),
  );
}

/** Whether a comment names people of the conversation, and `by` is not one of them. */
function isForOthers(body: string, by: string | null, people: readonly Message[]): boolean {
  const named = [...body.replace(/^\s*>.*$/gm, "").matchAll(/@([A-Za-z0-9-]+)/g)]
    .map(([, login]) => login!)
    .filter((login) => people.some((person) => same(person.by, login)));
  return named.length > 0 && !named.some((login) => same(login, by));
}

/**
 * What people wrote that nothing shows to be answered. A newer commit shows nothing: it may be
 * about something else. `unsure` would be open too, if GitHub had said that it is not resolved.
 */
export function asksOf({
  messages,
  waiting,
  committedAt,
  settledAt,
}: Pick<TurnFacts, "messages" | "waiting" | "committedAt" | "settledAt">): {
  open: Message[];
  unsure: Message[];
} {
  // What bots say is never a question.
  const people = messages.filter(({ who }) => who === "person");
  const yours = messages.filter(({ who }) => who === "you");
  const asks = people.filter((message) => {
    const { by, at, verdict, body, code } = message;
    if (verdict === "approved" || verdict === "dismissed") return false;
    // All that such a review asks is in its comments on the code.
    if (verdict !== null && body.trim() === "") return false;
    if (ms(at) <= ms(settledAt) || isApprovedSince(message, people)) return false;
    const later = yours.filter((mine) => ms(mine.at) > ms(at));
    if (code !== null) {
      return (
        code.state !== "resolved" &&
        // What was written after the lines had changed is about the code as it is now.
        !(code.state === "outdated" && ms(at) <= ms(committedAt)) &&
        !later.some((mine) => mine.code?.thread === code.thread) &&
        // The comments of a review have its time.
        !people.some(
          (review) =>
            review.verdict === "dismissed" && same(review.by, by) && ms(review.at) === ms(at),
        )
      );
    }
    if (verdict !== null && waiting.some((login) => same(login, by))) return false;
    return !later.some((mine) => mine.code === null && !isForOthers(mine.body, by, people));
  });
  return {
    open: asks.filter(({ code }) => code?.state !== "unknown"),
    unsure: asks.filter(({ code }) => code?.state === "unknown"),
  };
}

const threadsIn = (messages: readonly Message[]): number =>
  new Set(messages.flatMap(({ code }) => code?.thread ?? [])).size;

export function turnOf(facts: TurnFacts): Turn {
  const { messages, failing } = facts;
  const { open, unsure } = asksOf(facts);
  const people = messages.filter(({ who }) => who === "person");
  const blocking = people.filter(
    (review) => review.verdict === "changes" && !isApprovedSince(review, people),
  );
  const asked = open.length + unsure.length > 0;

  const todo: string[] = [];
  const newest = open.at(-1);
  if (newest !== undefined) {
    const review = blocking.findLast(({ by }) => open.some((ask) => same(ask.by, by)));
    const { by, at } = review ?? newest;
    const threads = threadsIn(open);
    todo.push(
      review === undefined ? `${name(by)} wrote to you.` : `${name(by)} asked for changes.`,
      ...(threads === 0
        ? []
        : [
            threads === 1
              ? "1 discussion in the code is open."
              : `${threads} discussions in the code are open.`,
          ]),
      ...(ms(facts.committedAt) > ms(at)
        ? [`Updated since${review === undefined ? "" : " the review"}, not answered yet.`]
        : []),
    );
  }
  if (facts.conflict) {
    todo.push(`It conflicts with ${facts.base} and has to be brought up to date.`);
  }
  if (failing.length > 0) {
    const more = failing.length - NAMED;
    todo.push(
      `${failing.length === 1 ? "A check" : `${failing.length} checks`} failed: ${failing.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
    );
  }
  if (facts.draft) {
    todo.push("It is still a draft. Mark it as ready on GitHub when you want a review.");
  }
  const count = threadsIn(unsure);
  const doubt =
    count === 0
      ? []
      : [
          `GitHub did not say whether ${count === 1 ? "a discussion" : `${count} discussions`} in the code ${count === 1 ? "is" : "are"} resolved.`,
        ];
  if (todo.length > 0) {
    return {
      turn: "you",
      reason: [...todo, ...doubt].join(" "),
      since: open[0]?.at ?? null,
      asked,
    };
  }
  const state = (turn: PullTurn, reason: string): Turn => ({ turn, reason, since: null, asked });
  if (doubt.length > 0) {
    return state("unknown", `${name(unsure.at(-1)!.by)} wrote to you. ${doubt.join("")}`);
  }
  if (facts.running > 0) return state("maintainer", "The checks are still running.");
  if (facts.own) return state("you", "It is your own project. Merge it when you are ready.");
  const review = blocking.at(-1);
  if (review !== undefined) {
    return state("maintainer", `It waits for ${name(review.by)} to look again.`);
  }
  const approval = people.findLast(({ verdict }) => verdict === "approved");
  if (approval !== undefined) {
    return state("maintainer", `${name(approval.by)} approved it. It waits to be merged.`);
  }
  return state(
    "maintainer",
    people.length > 0
      ? "Nothing is left to answer. It waits for a maintainer."
      : "It waits for a first review.",
  );
}
