/** The one rule for whose turn a sent pull request is. */
import { describe, expect, it } from "vitest";
import { turnOf, type TurnFacts } from "../src/scout/pulls/turn.js";

type Message = TurnFacts["messages"][number];
const at = (day: number): string => new Date(Date.UTC(2026, 11, day)).toISOString();
const said = (
  who: Message["who"],
  day: number,
  verdict: Message["verdict"] = null,
  by: string | null = who === "you" ? "me" : who === "bot" ? "ci[bot]" : "ann",
): Message => ({ who, at: at(day), verdict, by });

const turn = (over: Partial<TurnFacts> = {}) =>
  turnOf({
    draft: false,
    conflict: false,
    base: "main",
    own: false,
    failing: [],
    running: 0,
    messages: [],
    committedAt: at(1),
    settledAt: null,
    ...over,
  });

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
    ["your comment or review", { messages: [said("person", 3, "changes"), said("you", 4)] }],
    ["your newer commit", { messages: [said("person", 3, "changes")], committedAt: at(4) }],
    ["saying it needs no answer", { messages: [said("person", 3)], settledAt: at(4) }],
  ])("is answered by %s", (_name, facts) => {
    expect(turn(facts)).toMatchObject({
      turn: "maintainer",
      reason: "You answered. It waits for a maintainer.",
      asked: false,
    });
  });

  it("is yours again when they write after your answer", () => {
    const messages = [said("person", 3), said("you", 4), said("person", 5)];
    expect(turn({ messages })).toMatchObject({ turn: "you", since: at(5) });
  });

  it("never counts a bot, whatever it says", () => {
    expect(turn({ messages: [said("bot", 3), said("bot", 4, "changes")] }).turn).toBe("maintainer");
  });

  it("does not take a bot's message for an answer", () => {
    expect(turn({ messages: [said("person", 3), said("bot", 4)] }).turn).toBe("you");
  });

  it("waits to be merged after an approval, which takes back what that person asked before", () => {
    const messages = [said("person", 3, "changes"), said("person", 4, "approved")];
    expect(turn({ messages })).toMatchObject({
      turn: "maintainer",
      reason: "@ann approved it. It waits to be merged.",
    });
  });

  it("keeps what somebody else asked, and what the approval itself asks in the code", () => {
    const other = [said("person", 3, "changes", "bo"), said("person", 4, "approved")];
    expect(turn({ messages: other })).toMatchObject({ turn: "you" });
    const nit = [said("person", 4, "approved"), said("person", 4)];
    expect(turn({ messages: nit })).toMatchObject({ turn: "you" });
  });

  it("lets nobody without a name take back a message of nobody with a name", () => {
    const messages = [said("person", 3, null, null), said("person", 4, "approved", null)];
    expect(turn({ messages })).toMatchObject({ turn: "you", reason: "Somebody wrote to you." });
  });

  it("does not count a review that was dismissed", () => {
    expect(turn({ messages: [said("person", 3, "dismissed")] }).turn).toBe("maintainer");
  });

  it("shows failed checks only when nobody waits for an answer", () => {
    expect(turn({ failing: ["lint"] })).toMatchObject({
      turn: "checks",
      reason: "A check failed: lint.",
    });
    expect(turn({ failing: ["a", "b", "c", "d"] }).reason).toBe(
      "4 checks failed: a, b, c and 1 more.",
    );
    expect(turn({ failing: ["lint"], messages: [said("person", 3)] }).turn).toBe("you");
  });

  it("is yours for a conflict and for a draft, which no answer settles", () => {
    expect(turn({ conflict: true, failing: ["lint"] })).toMatchObject({
      turn: "you",
      reason: "It conflicts with main and has to be brought up to date.",
      asked: false,
    });
    expect(turn({ draft: true, settledAt: at(9) })).toMatchObject({ turn: "you", asked: false });
  });

  it("waits while checks run, and is yours to merge in your own project", () => {
    expect(turn({ own: true, running: 2 }).reason).toBe("The checks are still running.");
    expect(turn({ own: true })).toMatchObject({ turn: "you", asked: false });
  });
});
