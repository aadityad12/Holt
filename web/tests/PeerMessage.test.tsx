// @vitest-environment jsdom
import type { ChatEvent, StoredChatEvent } from "@holt/shared";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { toItems } from "../src/components/ChatView.js";
import { isPeerNote, PeerMessage } from "../src/components/PeerMessage.js";

afterEach(cleanup);

const OTHER = "holt-0a1b2c3d";
const note = (direction: "in" | "out"): ChatEvent => ({
  type: "note",
  text: "I change <b>a.txt</b>",
  session_id: OTHER,
  message: { direction, title: "Parser" },
});

it.each([
  ["in", "Message from another chat", "From Parser"],
  ["out", "Message to another chat", "To Parser"],
] as const)("says whose a message is, as text: %s", (direction, label, head) => {
  const event = note(direction);
  if (!isPeerNote(event)) throw new Error("not a message");
  render(
    <MemoryRouter>
      <PeerMessage note={event} />
    </MemoryRouter>,
  );
  const message = screen.getByRole("group", { name: label });
  expect(message.textContent).toBe(`${head}I change <b>a.txt</b>`);
  expect(within(message).getByRole("link", { name: "Parser" }).getAttribute("href")).toBe(
    `/work/${OTHER}/chat`,
  );
});

it("keeps each message apart, unlike the start and end of a helper", () => {
  const events = [note("out"), note("in")].map((event, i): StoredChatEvent => ({
    session_id: "holt-0123abcd",
    seq: i + 1,
    ts: "2026-12-30T10:00:00Z",
    type: event.type,
    event,
  }));
  expect(toItems(events)).toHaveLength(2);
});
