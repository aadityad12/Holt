// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChatWorkDto, SessionDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "../src/components/ChatPage.js";
import { ChatView } from "../src/components/ChatView.js";
import { PrimaryNav } from "../src/components/PrimaryNav.js";
import {
  displayWorkLine,
  formatWorkElapsed,
  formatWorkProgress,
  parseWorkEndedNote,
  RunningWorkStrip,
} from "../src/components/RunningWork.js";
import { SessionRow } from "../src/components/SessionRow.js";
import type { SocketLike } from "../src/terminal/connection.js";

const SESSION_ID = "holt-1234abcd";
const NOW = Date.parse("2026-12-24T12:14:00.000Z");

const makeWork = (overrides: Partial<ChatWorkDto> = {}): ChatWorkDto => ({
  id: "41-410",
  command: "make release",
  started_at: new Date(Date.now() - 14 * 60_000).toISOString(),
  line: "[182/289] Building CXX object src/function/scalar/least.cpp.o",
  progress: { done: 182, total: 289 },
  checked: true,
  ...overrides,
});

const makeSession = (overrides: Partial<SessionDto> = {}): SessionDto => ({
  id: SESSION_ID,
  key: "duckdb/duckdb#30326",
  slug: "duckdb__duckdb__30326",
  repo: "duckdb/duckdb",
  title: "Make DuckDB's least() and greatest() pick the right value",
  mode: "draft",
  kind: "chat",
  provider: "claude",
  model: "sonnet",
  effort: null,
  permission: "edit",
  status: "running",
  tmux_name: SESSION_ID,
  started_at: "2026-12-24T12:00:00.000Z",
  agent_started_at: "2026-12-24T12:00:00.000Z",
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 1,
  work: [makeWork()],
  ...overrides,
});

class FakeSocket implements SocketLike {
  static readonly OPEN = 1;
  binaryType = "blob";
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  message(payload: object): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("RunningWork formatting helpers", () => {
  it("formats elapsed time, progress labels, stripped lines, and ended notes", () => {
    expect(formatWorkElapsed("2026-12-24T12:13:30.000Z", NOW)).toBe("30 s");
    expect(formatWorkElapsed("2026-12-24T12:00:00.000Z", NOW)).toBe("14 min");
    expect(formatWorkElapsed("2026-12-24T10:09:00.000Z", NOW)).toBe("2 h 5 min");
    expect(formatWorkElapsed("2026-12-24T10:14:00.000Z", NOW)).toBe("2 h");

    const counted = makeWork();
    expect(formatWorkProgress(counted)).toBe("182 of 289");
    expect(displayWorkLine(counted)).toBe("Building CXX object src/function/scalar/least.cpp.o");

    const pct = makeWork({
      line: "Downloading 45% of archive",
      progress: { done: 45, total: 100 },
    });
    expect(formatWorkProgress(pct)).toBe("45%");
    expect(displayWorkLine(pct)).toBe("Downloading 45% of archive");

    const plain = makeWork({ line: "Compiling...", progress: null });
    expect(formatWorkProgress(plain)).toBeNull();
    expect(displayWorkLine(plain)).toBe("Compiling...");

    expect(parseWorkEndedNote('"make release" ended after 42 min')).toEqual({
      command: "make release",
      rest: "ended after 42 min",
    });
    expect(parseWorkEndedNote('"make release" was stopped after 30 s')).toEqual({
      command: "make release",
      rest: "was stopped after 30 s",
    });
    expect(
      parseWorkEndedNote(
        '"make release" is no longer running. It ended while Holt could not watch it.',
      ),
    ).toEqual({
      command: "make release",
      rest: "is no longer running. It ended while Holt could not watch it.",
    });
    expect(parseWorkEndedNote("Model changed to Opus")).toBeNull();
  });

  it("stops the spinner animation under prefers-reduced-motion", () => {
    const css = readFileSync(resolve(process.cwd(), "src/components/running-work.css"), "utf8");
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.work-spinner[^}]*animation:\s*none/s,
    );
  });
});

describe("RunningWorkStrip", () => {
  it("shows command, time, progress bar, latest line and count, and hides bar without progress", () => {
    const withProgress = makeWork();
    const withoutProgress = makeWork({
      id: "42-420",
      command: "cargo test",
      line: "running 18 tests",
      progress: null,
    });
    const unchecked = makeWork({
      id: "43-430",
      command: "python train.py",
      line: null,
      progress: null,
      checked: false,
    });
    render(
      <RunningWorkStrip sessionId={SESSION_ID} work={[withProgress, withoutProgress, unchecked]} />,
    );

    const items = screen.getAllByTestId("running-work-item");
    expect(items).toHaveLength(3);

    expect(within(items[0]!).getByText("make release")).toBeTruthy();
    expect(within(items[0]!).getByText("14 min")).toBeTruthy();
    expect(within(items[0]!).getByText("182 of 289")).toBeTruthy();
    expect(
      within(items[0]!).getByText("Building CXX object src/function/scalar/least.cpp.o"),
    ).toBeTruthy();
    const bar = within(items[0]!).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("182");
    expect(bar.getAttribute("aria-valuemax")).toBe("289");

    expect(within(items[1]!).getByText("cargo test")).toBeTruthy();
    expect(within(items[1]!).getByText("running 18 tests")).toBeTruthy();
    expect(within(items[1]!).queryByRole("progressbar")).toBeNull();

    expect(within(items[2]!).getByText("python train.py")).toBeTruthy();
    expect(within(items[2]!).getByText("Checking whether it is still running…")).toBeTruthy();
    expect(within(items[2]!).queryByRole("progressbar")).toBeNull();

    // Ticking elapsed time and output line are not inside aria-live so screen readers stay quiet.
    const liveStatus = screen.getByRole("status");
    expect(liveStatus.textContent).toBe("3 commands running: make release");
    expect(liveStatus.textContent).not.toContain("14 min");
    expect(liveStatus.textContent).not.toContain("182 of 289");
  });

  it("requires confirmation before posting Stop and reports errors cleanly", async () => {
    let fail = true;
    const stoppedSessions: SessionDto[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe(`/api/sessions/${SESSION_ID}/work/41-410/stop`);
      expect(init?.method).toBe("POST");
      if (fail) return jsonResponse(502, { error: "the work could not be stopped" });
      return jsonResponse(200, { session: makeSession({ work: [] }) });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <RunningWorkStrip
        sessionId={SESSION_ID}
        work={[makeWork()]}
        onStopped={(session) => stoppedSessions.push(session)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Stop this running command?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Stop this running command?")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop command" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("the work could not be stopped"),
    );

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Stop command" }));
    await waitFor(() => expect(stoppedSessions).toHaveLength(1));
    expect(stoppedSessions[0]!.work).toEqual([]);
  });

  it("renders hostile command and output text strictly as text nodes", () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert("xss")</script>';
    const { container } = render(
      <RunningWorkStrip
        sessionId={SESSION_ID}
        work={[makeWork({ command: hostile, line: hostile, progress: null })]}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getAllByText(hostile)).toHaveLength(2);
  });
});

describe("ChatView, ChatPage, PrimaryNav, and SessionRow integration", () => {
  it("formats ended-work notes with monospace command and keeps hostile text safe", () => {
    const sockets: FakeSocket[] = [];
    const { container } = render(
      <ChatView
        sessionId={SESSION_ID}
        session={makeSession({ work: [] })}
        socketFactory={() => {
          const socket = new FakeSocket();
          sockets.push(socket);
          return socket;
        }}
      />,
    );
    act(() => {
      sockets[0]!.open();
      sockets[0]!.message({
        type: "replay",
        session_id: SESSION_ID,
        events: [
          {
            session_id: SESSION_ID,
            seq: 1,
            ts: "2026-12-24T12:42:00.000Z",
            type: "note",
            event: { type: "note", text: '"make release" ended after 42 min' },
          },
          {
            session_id: SESSION_ID,
            seq: 2,
            ts: "2026-12-24T12:43:00.000Z",
            type: "note",
            event: { type: "note", text: '"<img src=x onerror=1>" was stopped after 10 s' },
          },
        ],
        status: "idle",
        queued_count: 0,
      });
    });
    const notes = screen.getAllByRole("note");
    expect(notes[0]!.textContent).toBe("make release ended after 42 min");
    expect(notes[0]!.querySelector("code")?.textContent).toBe("make release");
    expect(notes[1]!.textContent).toBe("<img src=x onerror=1> was stopped after 10 s");
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows running work in ChatPage header and confirms Stop session warns about the running command", async () => {
    const sockets: FakeSocket[] = [];
    const stopped = vi.fn();
    vi.stubGlobal(
      "WebSocket",
      class extends FakeSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `/api/sessions/${SESSION_ID}`) {
          return jsonResponse(200, { session: makeSession() });
        }
        if (url === `/api/sessions/${SESSION_ID}/stop` && init?.method === "POST") {
          stopped();
          return jsonResponse(200, {
            session: makeSession({
              status: "ended",
              ended_at: "2026-12-24T12:15:00.000Z",
              work: [],
            }),
          });
        }
        if (url.startsWith("/api/usage")) {
          return jsonResponse(404, { error: "not_found" });
        }
        return jsonResponse(200, { providers: [], last_choice: null, items: [] });
      }),
    );

    render(
      <MemoryRouter initialEntries={[`/work/${SESSION_ID}/chat`]}>
        <ChatPage sessionId={SESSION_ID} onUnauthorized={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.open();
    sockets[0]!.message({
      type: "replay",
      session_id: SESSION_ID,
      events: [],
      status: "idle",
      queued_count: 0,
    });

    await waitFor(() => {
      const header = document.querySelector(".chat-header-sub");
      expect(header?.textContent).toContain("Running: make release · 14 min");
      expect(header?.textContent).not.toContain("Ready");
    });

    // Stop session asks for confirmation that mentions the running command.
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop session" }));
    expect(stopped).not.toHaveBeenCalled();
    expect(screen.getByText("Stopping this chat also ends the running command.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm stop" }));
    await waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
  });

  it("shows a spinner in PrimaryNav and a running-command mark in SessionRow", () => {
    const { container } = render(
      <MemoryRouter initialEntries={[`/work/${SESSION_ID}/chat`]}>
        <PrimaryNav
          apps={[]}
          sessions={[
            {
              id: SESSION_ID,
              to: `/work/${SESSION_ID}/chat`,
              title: "Make DuckDB's least() and greatest()",
              state: "ready",
              label: "Ready",
              kind: "ok",
              runningWork: true,
            },
          ]}
          themeSwitch={null}
        />
        <SessionRow session={makeSession()} />
        <SessionRow
          session={makeSession({
            id: "holt-2222bbbb",
            status: "waiting",
            work: [makeWork(), makeWork({ id: "42-420", command: "npm test" })],
          })}
        />
      </MemoryRouter>,
    );

    const navLink = screen.getByRole("link", {
      name: "Make DuckDB's least() and greatest(), Ready, command running",
    });
    expect(navLink.querySelector(".work-spinner")).not.toBeNull();
    expect(screen.getByText("Running: make release")).toBeTruthy();
    expect(screen.getByText("Waiting for you")).toBeTruthy();
    expect(screen.getByText("2 commands running")).toBeTruthy();
    expect(container.querySelectorAll(".work-spinner").length).toBeGreaterThanOrEqual(3);
  });
});
