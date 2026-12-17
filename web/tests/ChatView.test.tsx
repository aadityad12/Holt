// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { ChatEvent, ChatServerMessage, StoredChatEvent } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatView } from "../src/components/ChatView.js";
import type { SocketLike } from "../src/terminal/connection.js";

const id = "holt-0123abcd";
class Socket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send = vi.fn();
  close() {
    this.readyState = 3;
  }
  message(message: ChatServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" });
  }
}
function stored(event: ChatEvent, seq: number): StoredChatEvent {
  return { session_id: id, seq, ts: "2026-12-16T00:00:00Z", type: event.type, event };
}
function setup(events: ChatEvent[] = [], status = "idle") {
  const sockets: Socket[] = [];
  const view = render(
    <ChatView
      sessionId={id}
      socketFactory={() => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      }}
    />,
  );
  const replay = (socket: Socket) =>
    socket.message({
      type: "replay",
      session_id: id,
      events: events.map((event, index) => stored(event, index + 1)),
      status,
      queued_count: 0,
    });
  act(() => replay(sockets[0]!));
  return { ...view, sockets, replay };
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ChatView", () => {
  it("renders messages, thinking, status, results, errors and permission requests safely", () => {
    const { container } = setup(
      [
        { type: "user_message", text: "Hello" },
        { type: "assistant_text", text: "<img src=x onerror=alert(1)>" },
        { type: "assistant_thinking_summary", summary: "Considering options" },
        { type: "status", state: "working" },
        { type: "permission_request", id: "p", tool: "Bash", input_summary: "<approve>" },
        { type: "result", duration: 1200, turns: 1, cost: 0.02 },
        { type: "error", message: "Oops" },
      ],
      "working",
    );
    expect(container.querySelector(".chat-bubble-user")?.textContent).toContain("Hello");
    expect(container.querySelector(".chat-bubble-assistant")?.textContent).toContain(
      "<img src=x onerror=alert(1)>",
    );
    expect(container.querySelectorAll("img, [onerror]")).toHaveLength(0);
    expect(screen.getByText("Thinking")).toBeTruthy();
    expect(screen.getByText("Considering options")).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.getByText(/Waiting for approval/)).toBeTruthy();
    expect(screen.getByText("<approve>")).toBeTruthy();
    expect(screen.getByText(/Turn done · 1.2s · 1 turn · \$0.02/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Oops");
  });
  it("joins collapsed tool cards and shows escaped details and colored diff lines", () => {
    const { container } = setup([
      {
        type: "tool_use",
        id: "t",
        name: "Edit",
        input_summary: "first\n<detail>",
        diff: "@@ hunk\n-old\n+<script>",
      },
      { type: "tool_result", id: "t", ok: true, output_summary: "<output>" },
    ]);
    const button = screen.getByRole("button", { name: /Edit.*first <detail>.*Done/ });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".chat-tool-body")).toBeNull();
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("<output>")).toBeTruthy();
    expect(container.querySelector(".chat-diff-add")?.textContent).toContain("+<script>");
    expect(container.querySelector(".chat-diff-del")?.textContent).toContain("-old");
    expect(container.querySelector(".chat-diff-hunk")?.textContent).toContain("@@ hunk");
    expect(container.querySelector("script")).toBeNull();
  });
  it("sends a queued message while working and displays the server queue count", () => {
    const { sockets } = setup([], "working");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Next task" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(JSON.parse(sockets[0]!.send.mock.calls[0]![0] as string)).toEqual({
      type: "user_message",
      text: "Next task",
    });
    act(() => sockets[0]!.message({ type: "status", state: "working", queued_count: 1 }));
    expect(screen.getByTestId("queued").textContent).toBe("1 queued");
  });
  it("replaces replayed history on reconnect and ignores duplicate live events", () => {
    vi.useFakeTimers();
    const events: ChatEvent[] = [{ type: "user_message", text: "Once" }];
    const { sockets, replay } = setup(events);
    act(() => sockets[0]!.drop());
    act(() => vi.advanceTimersByTime(1000));
    act(() => {
      replay(sockets[1]!);
      sockets[1]!.message({ type: "event", event: stored(events[0]!, 1) });
    });
    expect(screen.getAllByText("Once")).toHaveLength(1);
  });
  it("clears session state and sequence when the socket target changes", () => {
    const sockets: Socket[] = [];
    const factory = () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    };
    const view = render(<ChatView sessionId={id} socketFactory={factory} />);
    act(() => {
      sockets[0]!.message({
        type: "replay",
        session_id: id,
        events: [stored({ type: "assistant_text", text: "old message" }, 42)],
        status: "working",
        queued_count: 2,
      });
      sockets[0]!.message({ type: "error", reason: "queue_full" });
      sockets[0]!.onclose?.({ code: 1000, reason: "" });
    });
    view.rerender(
      <ChatView sessionId="holt-11111111" wsPath="/ws/chat/new" socketFactory={factory} />,
    );
    expect(screen.queryByText("old message")).toBeNull();
    expect(screen.queryByTestId("queued")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled).toBe(false);
    act(() =>
      sockets[1]!.message({
        type: "event",
        event: stored({ type: "assistant_text", text: "new message" }, 1),
      }),
    );
    expect(screen.getByText("new message")).toBeTruthy();
  });
  it("keeps the composer after the scrollable log with phone-width CSS", () => {
    const { container } = setup();
    const view = container.querySelector(".chat-view")!;
    expect(view.querySelector(".chat-log")?.nextElementSibling?.className).toBe("chat-composer");
    const css = readFileSync("src/styles/app.css", "utf8");
    expect(css).toMatch(/\.chat-view\s*\{[^}]*display:\s*flex/s);
    expect(css).toMatch(/\.chat-log\s*\{[^}]*overflow-y:\s*auto/s);
    expect(css).toMatch(/\.chat-composer\s*\{[^}]*position:\s*sticky/s);
    expect(css).toContain("@media (max-width: 400px)");
  });
});
