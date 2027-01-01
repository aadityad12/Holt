// @vitest-environment jsdom
import type { ChatEvent, SessionDto, StoredChatEvent } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api.js";
import { ChatView, toItems } from "../src/components/ChatView.js";
import type { SocketLike } from "../src/terminal/connection.js";

vi.mock("../src/api.js", { spy: true });

const PARENT = "holt-0123abcd";
const HELPER = "holt-0a1b2c3d";
const T0 = Date.parse("2026-12-30T10:00:00Z");

const START: ChatEvent = {
  type: "note",
  text: "Helper on Opus 5.6 (Claude): Review: the <b>parser</b>",
  session_id: HELPER,
};
const over = (outcome: "done" | "failed" | "stopped"): ChatEvent => ({
  type: "note",
  text: `Helper ${outcome}: Review: the <b>parser</b>`,
  session_id: HELPER,
  outcome,
});

const stored = (event: ChatEvent, seq: number): StoredChatEvent => ({
  session_id: PARENT,
  seq,
  ts: new Date(T0 + (seq - 1) * 120_000).toISOString(),
  type: event.type,
  event,
});

const says = (extra: Partial<SessionDto>) =>
  vi.mocked(api.fetchSession).mockResolvedValue({
    session: { id: HELPER, status: "running", ended_at: null, ...extra },
  } as never);

/** The chat with these events, once what it asks for has come. */
async function show(events: ChatEvent[]) {
  let socket!: SocketLike;
  render(
    <MemoryRouter>
      <ChatView
        sessionId={PARENT}
        socketFactory={() =>
          (socket = {
            binaryType: "blob",
            readyState: 1,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send: vi.fn(),
            close: vi.fn(),
          })
        }
      />
    </MemoryRouter>,
  );
  const message = (data: object) =>
    act(async () => {
      socket.onmessage?.({ data: JSON.stringify(data) });
      await vi.advanceTimersByTimeAsync(0);
    });
  await message({
    type: "replay",
    session_id: PARENT,
    events: events.map((event, i) => stored(event, i + 1)),
    status: "working",
    queued_count: 0,
  });
  return {
    add: (event: ChatEvent, seq: number) => message({ type: "event", event: stored(event, seq) }),
  };
}
const row = () => screen.getByRole("group", { name: "Helper" });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0 + 60_000);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("a helper in the chat that started it", () => {
  it("shows its task, model and progress, and leads to its chat", async () => {
    says({});
    const chat = await show([START]);
    expect(row().textContent).toBe("Review: the <b>parser</b>Opus 5.6 (Claude)Working1 minStop");
    expect(screen.getByRole("link").getAttribute("href")).toBe(`/work/${HELPER}/chat`);
    await chat.add(over("done"), 3);
    expect(row().textContent).toBe("Review: the <b>parser</b>Opus 5.6 (Claude)Done4 min");
    // Nothing more is asked about one that has ended.
    vi.mocked(api.fetchSession).mockClear();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(api.fetchSession).not.toHaveBeenCalled();
  });

  it("says that it waits for the owner", async () => {
    says({ agent_state: "waiting" });
    await show([START]);
    expect(row().textContent).toContain("Needs your approval");
    expect(screen.getByRole("link", { name: "Review" }).getAttribute("href")).toBe(
      `/work/${HELPER}/chat`,
    );
  });

  it("is stopped with a second tap, and says when it could not be", async () => {
    says({});
    vi.mocked(api.postStopSession).mockRejectedValue(new Error("offline"));
    await show([START]);
    fireEvent.click(within(row()).getByRole("button", { name: "Stop" }));
    expect(api.postStopSession).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop it?" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.postStopSession).toHaveBeenCalledExactlyOnceWith(HELPER);
    expect(screen.getByRole("alert").textContent).toBe("The helper could not be stopped.");
    expect(within(row()).getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("is over when Holt restarted under it", async () => {
    says({ status: "ended", ended_at: new Date(T0 + 300_000).toISOString() });
    await show([START]);
    expect(row().textContent).toBe("Review: the <b>parser</b>Opus 5.6 (Claude)Stopped5 min");
  });

  it("is still shown when its start is no longer in the history", async () => {
    await show([over("failed")]);
    expect(row().textContent).toBe("Review: the <b>parser</b>Failed");
    expect(api.fetchSession).not.toHaveBeenCalled();
  });

  it("keeps helpers apart", () => {
    const other = { ...START, session_id: "holt-ffffffff" } as ChatEvent;
    const items = toItems([START, other, over("done")].map(stored));
    expect(items).toMatchObject([{ stored: { seq: 0 }, end: { seq: 2 } }, { stored: { seq: 1 } }]);
    expect(items[1]).not.toHaveProperty("end");
  });
});
