// @vitest-environment jsdom
import type { ChatEvent, StoredChatEvent } from "@holt/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { toItems } from "../src/components/ChatView.js";
import { GivenNote, isGivenNote } from "../src/components/GivenNote.js";

afterEach(cleanup);

const given = (text: string, left_out = 0) => {
  const event: ChatEvent = {
    type: "note",
    text,
    given: { text: "<b>exact</b>\nwords", provider: "codex", notes: "", left_out },
  };
  if (!isGivenNote(event)) throw new Error("not one");
  return event;
};
const items = (...events: ChatEvent[]) =>
  toItems(
    events.map((event, i): StoredChatEvent => ({
      session_id: "holt-0123abcd",
      seq: i + 1,
      ts: "2026-12-30T10:00:00Z",
      type: event.type,
      event,
    })),
  ).map((item) => (item.kind === "event" ? item.stored.event : undefined));

const switched: ChatEvent = { type: "note", text: "Switched to Codex" };
const asked: ChatEvent = { type: "user_message", text: "Go on" };

it("opens to the exact text, as text, and says what did not fit", () => {
  const { container } = render(<GivenNote note={given("Codex was given 2 of 5", 3)} />);
  expect(screen.getByText("Codex was given 2 of 5")).toBeTruthy();
  expect(container.querySelector("pre")?.textContent).toBe("<b>exact</b>\nwords");
  expect(container.textContent).toContain("3 older messages and steps did not fit");
});

it("does not speak of what was left out when nothing was", () => {
  const { container } = render(<GivenNote note={given("Codex was given 2 of 2")} />);
  expect(container.textContent).not.toContain("did not fit");
});

it("takes the place of the line that said the model was switched", () => {
  const more = given("Switched to Codex. It was given 2 of 5");
  expect(items(switched, asked, more)).toEqual([more, asked]);
});

it("stays after the message when there was no switch right before", () => {
  const plain = given("Codex was given 2 of 5");
  expect(items(switched, asked, plain)).toEqual([switched, asked, plain]);
  const other = given("Switched to Opus. It was given 2 of 5");
  expect(items(switched, asked, other)).toEqual([switched, asked, other]);
});
