// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { ChatEvent, ChatServerMessage, SessionDto, StoredChatEvent } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it("puts a suggested first message in the composer without sending it", () => {
    const { sockets } = setup();
    fireEvent.click(screen.getByRole("button", { name: /^Read the issue/ }));
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(input.value).toMatch(/^Read the issue/);
    expect(document.activeElement).toBe(input);
    expect(sockets[0]!.send).not.toHaveBeenCalled();
  });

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
    expect(container.querySelector(".chat-assistant")?.textContent).toContain(
      "<img src=x onerror=alert(1)>",
    );
    expect(container.querySelectorAll("img, [onerror]")).toHaveLength(0);
    expect(screen.getByText("Thinking")).toBeTruthy();
    expect(screen.getByText("Considering options")).toBeTruthy();
    expect(screen.getByText("The agent is working")).toBeTruthy();
    expect(screen.getByText(/Waiting for approval/)).toBeTruthy();
    expect(screen.getByText("<approve>")).toBeTruthy();
    expect(screen.getByText("1.2s")).toBeTruthy();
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
    const button = screen.getByRole("button", { name: /Done.*Edit.*first <detail>/ });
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
  describe("a run of tool calls", () => {
    let last = 0;
    const DIFF = "--- /w/a.ts\n+++ /w/a.ts\n@@\n-old\n+new";
    const call = (name: string, ok?: boolean, diff?: string): ChatEvent[] => {
      const id = `call-${++last}`;
      return [
        {
          type: "tool_use",
          id,
          name,
          input_summary: `{"command":"${name} it"}`,
          ...(diff === undefined ? {} : { diff }),
        },
        ...(ok === undefined
          ? []
          : [{ type: "tool_result", id, ok, output_summary: "out" } as const]),
      ];
    };
    const rows = (container: HTMLElement) =>
      [...container.querySelectorAll(".chat-tool-name")].map((node) => node.textContent);
    const fold = (name: string) => screen.getByRole("button", { name });

    it("folds what is finished, thinking included, into one line that opens", () => {
      const { container } = setup([
        { type: "assistant_thinking_summary", summary: "First, look" },
        ...call("Read", true),
        { type: "assistant_thinking_summary", summary: "Then change it" },
        ...call("Edit", true, DIFF),
        ...call("Edit", true, DIFF),
        ...call("Bash", true),
        { type: "assistant_text", text: "Done." },
      ]);
      const line = fold("4 steps, 1 file changed");
      expect(line.getAttribute("aria-expanded")).toBe("false");
      expect(rows(container)).toEqual([]);
      expect(screen.queryByText("Thinking")).toBeNull();
      fireEvent.click(line);
      expect(line.getAttribute("aria-expanded")).toBe("true");
      expect(rows(container)).toEqual(["Read", "Edit", "Edit", "Bash"]);
      expect(screen.getAllByText("Thinking")).toHaveLength(2);
      fireEvent.click(line);
      expect(rows(container)).toEqual([]);
    });

    it("counts every file of a patch, a deleted one too, and none of a failed edit", () => {
      setup([
        ...call("Edit", true, `${DIFF}\n--- /w/gone.ts\n+++ /dev/null\n-x`),
        ...call("Write", true, "--- /dev/null\n+++ /w/new.ts\n+x"),
        ...call("Edit", false, "--- /w/no.ts\n+++ /w/no.ts\n+x"),
      ]);
      expect(fold("3 steps, 1 failed, 3 files changed")).toBeTruthy();
    });

    it("keeps a failed and a running step in sight", () => {
      const { container } = setup(
        [...call("Read", true), ...call("Grep", true), ...call("Bash", false), ...call("Test")],
        "working",
      );
      expect(fold("3 steps, 1 failed")).toBeTruthy();
      expect(rows(container)).toEqual(["Bash", "Test"]);
      expect(screen.getByRole("button", { name: /^Failed/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Running/ })).toBeTruthy();
    });

    it("never folds an approval, and starts a new run after it", () => {
      const { container } = setup(
        [
          ...call("Read", true),
          ...call("Read", true),
          { type: "permission_request", id: "p", tool: "Bash", input_summary: "rm it" },
          ...call("Bash", true),
        ],
        "waiting",
      );
      expect(fold("2 steps")).toBeTruthy();
      expect(screen.getByText("rm it")).toBeTruthy();
      expect(rows(container), "one step alone is a line already").toEqual(["Bash"]);
    });

    it("stays open while more steps arrive", () => {
      const { container, sockets } = setup([...call("Read", true), ...call("Grep", true)]);
      fireEvent.click(fold("2 steps"));
      const [use, result] = call("Bash", true);
      act(() => {
        sockets[0]!.message({ type: "event", event: stored(use!, 5) });
        sockets[0]!.message({ type: "event", event: stored(result!, 6) });
      });
      expect(fold("3 steps").getAttribute("aria-expanded")).toBe("true");
      expect(rows(container)).toEqual(["Read", "Grep", "Bash"]);
    });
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
  it("refits the message box when its width changes, and stops watching it after", () => {
    const watched = new Map<Element, () => void>();
    const disconnected: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        element?: Element;
        constructor(private readonly changed: () => void) {}
        observe(element: Element) {
          this.element = element;
          watched.set(element, this.changed);
        }
        disconnect() {
          if (this.element !== undefined) disconnected.push(this.element);
        }
      },
    );
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => (run(), 1));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { unmount } = setup();
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    let width = 600;
    let height = 26;
    Object.defineProperty(input, "clientWidth", { get: () => width });
    Object.defineProperty(input, "scrollHeight", { get: () => height });
    watched.get(input)!();
    expect(input.style.height).toBe("26px");

    width = 250;
    height = 44;
    watched.get(input)!();
    expect(input.style.height).toBe("44px");

    // The same width again, as after its own change of height, sets nothing.
    height = 70;
    watched.get(input)!();
    expect(input.style.height).toBe("44px");

    unmount();
    expect(disconnected).toContain(input);
    vi.unstubAllGlobals();
  });

  it("keeps the composer after the scrollable log with phone-width CSS", () => {
    const { container } = setup();
    const view = container.querySelector(".chat-view")!;
    expect(view.querySelector(".chat-log")?.nextElementSibling?.className).toBe("chat-composer");
    const css = readFileSync("src/styles/chat.css", "utf8");
    expect(css).toMatch(/\.chat-view\s*\{[^}]*display:\s*flex/s);
    expect(css).toMatch(/\.chat-log\s*\{[^}]*overflow-y:\s*auto/s);
    // The composer never shrinks away: the log above it does.
    expect(css).toMatch(/\.chat-composer\s*\{[^}]*flex:\s*none/s);
    expect(css).toContain("@media (max-width: 640px)");
  });

  it("copies an answer with a button that has a name and no words", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    setup([{ type: "assistant_text", text: "Use **SQLite**." }]);
    const copy = screen.getByRole("button", { name: "Copy message" });
    expect(copy.textContent).toBe("");
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledExactlyOnceWith("Use **SQLite**.");
    expect(await screen.findByRole("button", { name: "Copied message" })).toBeTruthy();
  });

  it("renders note events, model attribution, live streaming deltas, and clears stream on final text", () => {
    const { container, sockets } = setup([
      { type: "note", text: "Started on o/r#7" },
      { type: "assistant_text", text: "Summary with `code`.", model: "claude-opus-5-5" },
      {
        type: "result",
        duration: 2000,
        turns: 1,
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      },
    ]);
    expect(screen.getByRole("note").textContent).toBe("Started on o/r#7");
    expect(container.querySelector(".chat-bubble-user")).toBeNull();
    expect(screen.getByTestId("assistant-model").textContent).toBe("claude-opus-5-5 · High");

    act(() => {
      sockets[0]!.message({
        type: "stream",
        text: "Streaming **part**",
        model: "claude-sonnet-5-5",
      });
    });
    expect(screen.getByTestId("chat-streaming").textContent).toContain("Streaming part");

    act(() => {
      sockets[0]!.message({
        type: "event",
        event: stored(
          { type: "assistant_text", text: "Final answer", model: "claude-sonnet-5-5" },
          4,
        ),
      });
    });
    expect(screen.queryByTestId("chat-streaming")).toBeNull();
    expect(screen.getByText("Final answer")).toBeTruthy();
  });

  const catalog = {
    provider: "claude",
    label: "Claude",
    default_model: "default",
    default_effort: null,
    source: "cli" as const,
    models: [
      {
        id: "default",
        display_name: "Default (recommended)",
        resolved_model: "claude-opus-5-5",
        supported_efforts: ["low" as const],
      },
      {
        id: "opus",
        display_name: "Opus 5.5",
        resolved_model: "claude-opus-5-5",
        supported_efforts: [
          "low" as const,
          "medium" as const,
          "high" as const,
          "xhigh" as const,
          "max" as const,
        ],
      },
      {
        id: "claude-haiku-4-5-20251001",
        display_name: "Haiku 4.5",
        overflow: true,
        supported_efforts: [],
      },
    ],
  };
  const opus = { provider: "claude", model: "opus", effort: "high" as const };
  const sentLast = (socket: Socket) =>
    JSON.parse(socket.send.mock.calls.at(-1)![0] as string) as unknown;

  it("groups models by provider, offers only supported efforts, and says when a change waits", () => {
    const { sockets } = setup([], "working");
    act(() =>
      sockets[0]!.message({
        type: "model_state",
        active: opus,
        pending: null,
        providers: [catalog],
      }),
    );
    expect(screen.queryByTestId("model-pending-note")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Choose effort level/ }));
    expect(screen.getByRole("option", { name: "Extra high" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "Max" }));
    expect(sentLast(sockets[0]!)).toEqual({ type: "set_model", ...opus, effort: "max" });

    // The server says the change waits for the turn to end; the controls show what waits.
    act(() =>
      sockets[0]!.message({
        type: "model_state",
        active: opus,
        pending: { ...opus, effort: "max" },
        providers: [catalog],
      }),
    );
    expect(screen.getByTestId("model-pending-note").textContent).toBe(
      "Applies to next turn: Opus 5.5 · Max",
    );

    // Older models are folded away until asked for. One without efforts has no effort control.
    fireEvent.click(screen.getByRole("button", { name: "Choose model: Opus 5.5" }));
    expect(screen.getByRole("group", { name: "Claude" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Haiku 4\.5/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More models" }));
    fireEvent.click(screen.getByRole("option", { name: /Haiku 4\.5/ }));
    expect(sentLast(sockets[0]!)).toEqual({
      type: "set_model",
      provider: "claude",
      model: "claude-haiku-4-5-20251001",
      effort: null,
    });
    act(() =>
      sockets[0]!.message({
        type: "model_state",
        active: { provider: "claude", model: "claude-haiku-4-5-20251001", effort: null },
        pending: null,
        providers: [catalog],
      }),
    );
    expect(screen.queryByRole("button", { name: /Choose effort level/ })).toBeNull();
  });

  it("closes a picker list on Escape and returns to its button", () => {
    const { sockets } = setup();
    act(() =>
      sockets[0]!.message({
        type: "model_state",
        active: opus,
        pending: null,
        providers: [catalog],
      }),
    );
    const trigger = screen.getByRole("button", { name: "Choose model: Opus 5.5" });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /Opus 5\.5/ }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: /Default/ }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps what the owner wrote as written, and offers Stop only during a turn", () => {
    const { container, sockets } = setup([{ type: "user_message", text: "a\n# b" }], "working");
    expect(container.querySelector(".chat-bubble-user")?.textContent).toBe("a\n# b");
    expect(container.querySelector(".chat-bubble-user h1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(sentLast(sockets[0]!)).toEqual({ type: "cancel" });
    act(() => sockets[0]!.message({ type: "status", state: "idle", queued_count: 0 }));
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("says a chat has ended instead of offering a composer", () => {
    setup([], "ended");
    expect(screen.getByText("This chat has ended.")).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
  });

  it("continues a paused chat with the next message, and keeps the text when it cannot", async () => {
    const sockets: Socket[] = [];
    const factory = () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    };
    const running: SessionDto = {
      id,
      key: "o/r#7",
      slug: "o__r__7",
      repo: "o/r",
      title: null,
      mode: "pair",
      kind: "chat",
      provider: "claude",
      tmux_name: id,
      status: "running",
      started_at: "2026-12-16T00:00:00Z",
      agent_started_at: null,
      ended_at: null,
      exit_code: null,
      end_reason: null,
      started_by: "owner",
      unattended_since: null,
      own_changed: false,
      own_changed_at: null,
      own_banner: null,
      viewers: 0,
    };
    const calls: [string, unknown][] = [];
    let refuse = true;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: { body: string }) => {
        calls.push([url, JSON.parse(init.body)]);
        const json = (status: number, body: object) =>
          Promise.resolve(
            new Response(JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            }),
          );
        if (refuse) return json(429, { error: "3 sessions are active already; stop one first" });
        if (url.endsWith("/continue")) return json(200, { session: running });
        return json(202, { ok: true, queued: false });
      }),
    );
    render(
      <ChatView
        sessionId={id}
        session={{ key: "o/r#7", mode: "pair", permission: "edit", can_continue: true }}
        socketFactory={factory}
      />,
    );
    const ended = {
      type: "replay" as const,
      session_id: id,
      events: [],
      status: "ended",
      queued_count: 0,
    };
    act(() => {
      sockets[0]!.message(ended);
      sockets[0]!.onclose?.({ code: 4410, reason: "session ended" });
    });
    expect(screen.queryByText("This chat has ended.")).toBeNull();
    expect(screen.getByText(/The agent is not running/)).toBeTruthy();
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.change(input, { target: { value: "go on" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("stop one first");
    expect(input.value).toBe("go on");
    expect(sockets).toHaveLength(1);

    refuse = false;
    calls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    expect(calls).toEqual([
      [`/api/sessions/${id}/continue`, {}],
      [`/api/sessions/${id}/messages`, { text: "go on", attachment_ids: [] }],
    ]);
    act(() => sockets[1]!.message({ ...ended, status: "working" }));
    expect(screen.queryByText(/The agent is not running/)).toBeNull();
    expect(input.value).toBe("");
    vi.unstubAllGlobals();
  });

  it("stops following new words once the owner scrolls up, however little, until they are at the end again", () => {
    const { sockets } = setup([{ type: "user_message", text: "Go" }], "working");
    const log = screen.getByRole("log", { name: "Conversation" });
    Object.defineProperties(log, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    const say = (text: string) => act(() => sockets[0]!.message({ type: "stream", text }));
    say("One");
    expect(log.scrollTop).toBe(1000);
    log.scrollTop = 600;
    fireEvent.scroll(log);
    log.scrollTop = 560;
    fireEvent.scroll(log);
    say("One two");
    expect(log.scrollTop).toBe(560);
    // Down again, close to the end.
    log.scrollTop = 590;
    fireEvent.scroll(log);
    say("One two three");
    expect(log.scrollTop).toBe(1000);
  });

  it("keeps following when the page grew before the browser told of the last scroll", () => {
    const { sockets } = setup([{ type: "user_message", text: "Go" }], "working");
    const log = screen.getByRole("log", { name: "Conversation" });
    const height = (value: number) =>
      Object.defineProperty(log, "scrollHeight", { value, configurable: true });
    height(1000);
    const say = (text: string) => act(() => sockets[0]!.message({ type: "stream", text }));
    say("One");
    height(1200);
    fireEvent.scroll(log);
    expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
    say("One two");
    expect(log.scrollTop).toBe(1200);
  });

  it("keeps following while a typeface arrives, which moves the words a little", () => {
    const fonts = Object.assign(new EventTarget(), { status: "loading" });
    Object.defineProperty(document, "fonts", { value: fonts, configurable: true });
    try {
      const { sockets } = setup([{ type: "user_message", text: "Go" }], "working");
      const log = screen.getByRole("log", { name: "Conversation" });
      Object.defineProperties(log, {
        scrollHeight: { value: 1000, configurable: true },
        clientHeight: { value: 400, configurable: true },
      });
      act(() => sockets[0]!.message({ type: "stream", text: "One" }));
      log.scrollTop = 597;
      fireEvent.scroll(log);
      fonts.status = "loaded";
      fonts.dispatchEvent(new Event("loadingdone"));
      expect(log.scrollTop).toBe(1000);
      // Far up is to read on there, also meanwhile.
      fonts.status = "loading";
      log.scrollTop = 200;
      fireEvent.scroll(log);
      fonts.dispatchEvent(new Event("loadingdone"));
      expect(log.scrollTop).toBe(200);
    } finally {
      Reflect.deleteProperty(document, "fonts");
    }
  });

  it("sends on Enter on desktop, newlines on Shift+Enter, and does not send on Enter on touch keyboards", () => {
    const matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal("matchMedia", matchMedia);
    const { sockets } = setup();
    const input = screen.getByLabelText("Message");

    fireEvent.change(input, { target: { value: "Line 1" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(sockets[0]!.send).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(sockets[0]!.send).toHaveBeenCalledTimes(1);

    // Coarse pointer (touch): Enter does NOT send; button sends.
    matchMedia.mockReturnValue({ matches: true });
    fireEvent.change(input, { target: { value: "Touch msg" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sockets[0]!.send).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sockets[0]!.send).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("batches rapid stream_delta packets to one animation frame, clears on final text, and flushes in background tabs", () => {
    const rafQueue: FrameRequestCallback[] = [];
    let rafCalls = 0;
    const cancelSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCalls++;
      rafQueue.push(cb);
      return rafCalls;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);

    const { sockets } = setup([{ type: "user_message", text: "Go" }], "working");
    act(() => {
      sockets[0]!.message({ type: "stream_delta", delta: "Hel", model: "claude-sonnet-5-5" });
      sockets[0]!.message({ type: "stream_delta", delta: "lo ", model: "claude-sonnet-5-5" });
      sockets[0]!.message({ type: "stream_delta", delta: "**world**", model: "claude-sonnet-5-5" });
    });
    // Coalesced into a single animation frame before paint.
    expect(rafCalls).toBe(1);
    expect(screen.queryByTestId("chat-streaming")).toBeNull();

    act(() => {
      rafQueue.shift()!(16);
    });
    expect(screen.getByTestId("chat-streaming").textContent).toContain("Hello world");

    // A pending frame is cancelled when the final assistant_text arrives first.
    act(() => {
      sockets[0]!.message({ type: "stream_delta", delta: " more" });
    });
    expect(rafCalls).toBe(2);
    act(() => {
      sockets[0]!.message({
        type: "event",
        event: stored({ type: "assistant_text", text: "Hello **world** more" }, 2),
      });
    });
    expect(cancelSpy).toHaveBeenCalledWith(2);
    expect(screen.queryByTestId("chat-streaming")).toBeNull();
    expect(screen.getByText(/Hello/).textContent).toContain("world");

    // When the tab is hidden, deltas still flush on a timer even though rAF does not run.
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    try {
      const before = rafCalls;
      act(() => {
        sockets[0]!.message({ type: "stream_delta", delta: "Background reply" });
      });
      expect(rafCalls).toBe(before);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.getByTestId("chat-streaming").textContent).toContain("Background reply");

      // Returning to the tab flushes any queued delta immediately.
      act(() => {
        sockets[0]!.message({ type: "stream_delta", delta: " now visible" });
      });
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(screen.getByTestId("chat-streaming").textContent).toContain(
        "Background reply now visible",
      );
    } finally {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      vi.unstubAllGlobals();
    }
  });
});
