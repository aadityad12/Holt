/** The one rule for whose turn a sent pull request is, and for what is still asked. */
import { describe, expect, it } from "vitest";
import { asksOf, turnOf, type TurnFacts } from "../src/scout/pulls/turn.js";

type Message = TurnFacts["messages"][number];
type State = NonNullable<Message["code"]>["state"];
const at = (day: number): string => new Date(Date.UTC(2026, 11, day)).toISOString();
let ids = 0;
const said = (
  who: Message["who"],
  day: number,
  verdict: Message["verdict"] = null,
  by: string | null = who === "you" ? "me" : who === "bot" ? "ci[bot]" : "ann",
  body = "Words.",
): Message => ({ id: `m${++ids}`, who, at: at(day), verdict, by, body, code: null });
/** A comment in the code, in the discussion `thread`. */
const inCode = (
  who: Message["who"],
  day: number,
  thread: string,
  state: State = "open",
  by?: string,
): Message => ({
  ...said(who, day, null, by),
  code: { path: "a.ts", line: 1, side: "new", hunk: "", thread, state },
});
/** A review that asks for changes and says all of it in the code. */
const changesInCode = (day: number, by = "ann") => said("person", day, "changes", by, "");

const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({
  draft: false,
  conflict: false,
  base: "main",
  own: false,
  failing: [],
  running: 0,
  messages: [],
  waiting: [],
  committedAt: at(1),
  settledAt: null,
  ...over,
});
const turn = (over: Partial<TurnFacts> = {}) => turnOf(facts(over));
const open = (over: Partial<TurnFacts>) => asksOf(facts(over)).open.map(({ id }) => id);

describe("whose turn a pull request is", () => {
  it("is the maintainer's before anybody has said anything", () => {
    expect(turn()).toEqual({
      turn: "maintainer",
      reason: "It waits for a first review.",
      since: null,
      asked: false,
    });
  });

  it("is yours after a person wrote, since their first unanswered message", () => {
    expect(turn({ messages: [said("person", 3), said("person", 5, null, "bo")] })).toEqual({
      turn: "you",
      reason: "@bo wrote to you.",
      since: at(3),
      asked: true,
    });
  });

  it("names the request for changes also when a comment follows it", () => {
    const messages = [said("person", 3, "changes"), said("person", 4, null, "bo")];
    expect(turn({ messages }).reason).toBe("@ann asked for changes.");
  });

  it.each([
    ["your comment", [said("person", 3), said("you", 4)], {}],
    ["saying it needs no answer", [said("person", 3)], { settledAt: at(4) }],
  ])("is answered by %s", (_name, messages, more) => {
    expect(turn({ messages, ...more })).toMatchObject({
      turn: "maintainer",
      reason: "Nothing is left to answer. It waits for a maintainer.",
      asked: false,
    });
  });

  it("is yours again when they write after your answer", () => {
    const messages = [said("person", 3), said("you", 4), said("person", 5)];
    expect(turn({ messages })).toMatchObject({ turn: "you", since: at(5) });
  });

  it("never counts a bot, whatever it says", () => {
    const messages = [said("bot", 3), said("bot", 4, "changes"), inCode("bot", 4, "t")];
    expect(turn({ messages }).turn).toBe("maintainer");
  });

  it("does not take a bot's message for an answer", () => {
    expect(turn({ messages: [said("person", 3), said("bot", 4)] }).turn).toBe("you");
  });

  it("waits to be merged after an approval, which takes back what that person asked before", () => {
    const messages = [
      inCode("person", 3, "t"),
      said("person", 3, "changes"),
      said("person", 4, "approved"),
    ];
    expect(turn({ messages })).toMatchObject({
      turn: "maintainer",
      reason: "@ann approved it. It waits to be merged.",
    });
  });

  it("keeps what somebody else asked, and what the approval itself asks in the code", () => {
    const other = [said("person", 3, "changes", "bo"), said("person", 4, "approved")];
    expect(turn({ messages: other })).toMatchObject({ turn: "you" });
    const nit = [said("person", 4, "approved"), inCode("person", 4, "t")];
    expect(turn({ messages: nit })).toMatchObject({ turn: "you" });
  });

  it("lets nobody without a name take back a message of nobody with a name", () => {
    const messages = [said("person", 3, null, null), said("person", 4, "approved", null)];
    expect(turn({ messages })).toMatchObject({ turn: "you", reason: "Somebody wrote to you." });
  });

  it("does not count a review that was dismissed, nor its comments in the code", () => {
    const messages = [inCode("person", 3, "t"), said("person", 3, "dismissed")];
    expect(turn({ messages }).turn).toBe("maintainer");
    expect(turn({ messages: [inCode("person", 2, "older"), ...messages] }).turn).toBe("you");
  });

  it("is yours when a check failed, also beside what somebody asked", () => {
    expect(turn({ failing: ["lint"] })).toEqual({
      turn: "you",
      reason: "A check failed: lint.",
      since: null,
      asked: false,
    });
    expect(turn({ failing: ["a", "b", "c", "d"] }).reason).toBe(
      "4 checks failed: a, b, c and 1 more.",
    );
    expect(turn({ failing: ["lint"], messages: [said("person", 3)] }).reason).toBe(
      "@ann wrote to you. A check failed: lint.",
    );
  });

  it("is yours for a conflict and for a draft, which no answer settles", () => {
    expect(turn({ conflict: true, failing: ["lint"] })).toMatchObject({
      turn: "you",
      reason: "It conflicts with main and has to be brought up to date. A check failed: lint.",
      asked: false,
    });
    expect(turn({ draft: true, settledAt: at(9) })).toMatchObject({
      turn: "you",
      reason: "It is still a draft. Mark it as ready on GitHub when you want a review.",
      asked: false,
    });
  });

  it("waits while checks run, and is yours to merge in your own project", () => {
    expect(turn({ own: true, running: 2 }).reason).toBe("The checks are still running.");
    expect(turn({ own: true })).toMatchObject({ turn: "you", asked: false });
  });
});

describe("the course of a review", () => {
  it("stays open after a push, which is an update and no answer", () => {
    const review = { messages: [said("person", 3, "changes")], committedAt: at(4) };
    expect(turn(review)).toMatchObject({
      turn: "you",
      reason: "@ann asked for changes. Updated since the review, not answered yet.",
      since: at(3),
      asked: true,
    });
    expect(turn({ messages: [said("person", 3)], committedAt: at(4) }).reason).toBe(
      "@ann wrote to you. Updated since, not answered yet.",
    );
  });

  it.each([
    ["you wrote below it", [said("you", 4)], {}],
    ["you asked for the review again on GitHub", [], { waiting: ["Ann"] }],
  ])("waits for the reviewer once %s", (_name, more, over) => {
    expect(turn({ messages: [said("person", 3, "changes"), ...more], ...over })).toMatchObject({
      turn: "maintainer",
      reason: "It waits for @ann to look again.",
    });
  });

  it("is not answered by a comment that is for somebody else", () => {
    const people = [said("person", 2, null, "bo"), said("person", 3, "changes")];
    const reply = (body: string) => said("you", 4, null, "me", body);
    expect(open({ messages: [...people, reply("@bo thanks, done.")] })).toEqual([people[1]!.id]);
    expect(open({ messages: [...people, reply("@bo @Ann both done.")] })).toEqual([]);
    // Nobody of the conversation, and a name that is only in a quote.
    expect(open({ messages: [...people, reply("Added `@Override`.")] })).toEqual([]);
    expect(open({ messages: [...people, reply("> @bo said so\n\nDone.")] })).toEqual([]);
  });

  it("asks for an answer in each discussion, whatever is said elsewhere", () => {
    const messages = [
      changesInCode(3),
      inCode("person", 3, "one"),
      inCode("person", 3, "two"),
      inCode("person", 4, "two", "open", "bo"),
      inCode("you", 5, "one"),
      said("you", 6),
    ];
    expect(turn({ messages, committedAt: at(7) })).toMatchObject({
      turn: "you",
      reason:
        "@ann asked for changes. 1 discussion in the code is open. Updated since the review, not answered yet.",
    });
    expect(turn({ messages: messages.slice(0, 4) }).reason).toBe(
      "@ann asked for changes. 2 discussions in the code are open.",
    );
  });

  it.each<[string, Message[]]>([
    ["answered", [inCode("person", 3, "t"), inCode("you", 4, "t")]],
    ["marked as resolved", [inCode("person", 3, "t", "resolved")]],
    ["about lines that have changed", [inCode("person", 3, "t", "outdated")]],
  ])("is done with a review in the code once every discussion is %s", (_name, messages) => {
    expect(turn({ messages: [changesInCode(3), ...messages], committedAt: at(4) })).toMatchObject({
      turn: "maintainer",
      reason: "It waits for @ann to look again.",
      asked: false,
    });
  });

  it("asks again when somebody writes on after the lines have changed", () => {
    const again = inCode("person", 5, "t", "outdated");
    const messages = [inCode("person", 3, "t", "outdated"), again];
    expect(open({ messages, committedAt: at(4) })).toEqual([again.id]);
  });

  it("keeps what a review says besides its comments in the code", () => {
    const review = said("person", 3, "changes");
    const messages = [review, inCode("person", 3, "t"), inCode("you", 4, "t")];
    expect(open({ messages })).toEqual([review.id]);
  });

  it("opens a discussion again when somebody writes after your answer", () => {
    const messages = [inCode("person", 3, "t"), inCode("you", 4, "t"), inCode("person", 5, "t")];
    expect(turn({ messages })).toMatchObject({ turn: "you", since: at(5) });
  });

  it("does not say whose turn it is when GitHub did not say what is resolved", () => {
    const messages = [inCode("person", 3, "t", "unknown")];
    expect(turn({ messages })).toEqual({
      turn: "unknown",
      reason: "@ann wrote to you. GitHub did not say whether a discussion in the code is resolved.",
      since: null,
      asked: true,
    });
    expect(turn({ messages: [...messages, inCode("you", 4, "t", "unknown")] }).turn).toBe(
      "maintainer",
    );
    expect(turn({ messages, settledAt: at(4) }).turn).toBe("maintainer");
    // What is certain decides, and the doubt is said too.
    expect(turn({ messages: [...messages, said("person", 4)] })).toMatchObject({
      turn: "you",
      reason: "@ann wrote to you. GitHub did not say whether a discussion in the code is resolved.",
    });
  });

  it("goes from the first review to the merge without asking twice", () => {
    const messages: Message[] = [];
    const now = (over: Partial<TurnFacts> = {}) => turn({ messages, ...over }).turn;
    messages.push(said("person", 3, "changes"), inCode("person", 3, "t"));
    expect(now()).toBe("you");
    messages.push(inCode("you", 4, "t"));
    expect(now({ committedAt: at(4) })).toBe("you");
    messages.push(said("you", 4));
    expect(now({ committedAt: at(4) })).toBe("maintainer");
    messages.push(said("person", 5, "approved"));
    expect(now({ committedAt: at(6) })).toBe("maintainer");
  });
});
