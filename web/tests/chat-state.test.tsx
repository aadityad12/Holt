// @vitest-environment jsdom
import type { ChatModelsResponse, SessionDto } from "@holt/shared";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "../src/components/ChatPage.js";
import type { ChatViewProps } from "../src/components/ChatView.js";
import { activeSessionsFirstWaiting, SessionRow } from "../src/components/SessionRow.js";
import { chatState } from "../src/components/session-status.js";

let view: ChatViewProps;
vi.mock("../src/components/ChatView.js", () => ({
  ChatView: (props: ChatViewProps) => {
    view = props;
    return null;
  },
}));

const ID = "holt-0123abcd";
const AT = "2026-12-01T00:00:00.000Z";
const session = (over: Partial<SessionDto> = {}): SessionDto => ({
  id: ID,
  key: null,
  slug: null,
  repo: null,
  title: "Fix",
  mode: "draft",
  kind: "chat",
  provider: "claude",
  tmux_name: ID,
  status: "running",
  started_at: AT,
  agent_started_at: AT,
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the state of a chat in a list", () => {
  const rested = { status: "ended", can_continue: true, end_reason: "idle" } as const;
  it.each([
    ["Needs approval", "waiting", { agent_state: "waiting" }],
    ["Paused", "paused", { agent_state: "idle", paused: { reason: "quota", at: AT } }],
    ["Working", "working", { agent_state: "working" }],
    ["Starting", "working", { status: "starting" }],
    ["Ready", "ready", { agent_state: "idle" }],
    ["Idle", "ended", rested],
    ["Ended", "ended", { status: "ended", end_reason: "stopped" }],
    // A terminal, or a server that says no more.
    ["Running", "working", {}],
    ["Waiting for you", "waiting", { kind: "terminal", status: "waiting" }],
    ["Waiting to be opened", "waiting", { kind: "terminal", status: "pending_attach" }],
  ] satisfies [string, string, Partial<SessionDto>][])("is %s", (label, state, over) => {
    expect(chatState(session(over))).toMatchObject({ label, state });
  });

  it("puts what waits for the owner first, and the idle ones last", () => {
    const ready = session({ id: "ready", agent_state: "idle" });
    const working = session({ id: "working", agent_state: "working" });
    const paused = session({ id: "paused", status: "ended", paused: { reason: "time", at: AT } });
    const waiting = session({ id: "waiting", agent_state: "waiting" });
    const ended = session({ id: "ended", status: "ended" });
    expect(
      activeSessionsFirstWaiting([ready, working, ended, paused, waiting]).map(({ id }) => id),
    ).toEqual(["waiting", "paused", "working", "ready"]);
  });

  it("names the command an idle chat left running, and both when it also works", () => {
    const work = [
      { id: "1-1", command: "make", started_at: AT, line: null, progress: null, checked: true },
    ];
    const row = (agent_state: "idle" | "working") =>
      render(
        <MemoryRouter>
          <SessionRow session={session({ agent_state, work })} />
        </MemoryRouter>,
      );
    row("idle");
    expect(screen.getByText("Running: make")).toBeTruthy();
    expect(screen.queryByText("Ready")).toBeNull();
    cleanup();
    row("working");
    expect(screen.getByText("Running: make")).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
  });
});

describe("a chat's page", () => {
  const signedOut = () => undefined;
  const CATALOG: ChatModelsResponse = { providers: [], last_choice: null };

  /** Each look at the session waits for its answer. */
  function open(listed?: SessionDto) {
    const looks: ((found: SessionDto) => Promise<void>)[] = [];
    vi.stubGlobal("fetch", (url: string) =>
      url === `/api/sessions/${ID}`
        ? new Promise<Response>((resolve) => {
            looks.push((found) =>
              act(async () => {
                resolve(new Response(JSON.stringify({ session: found })));
                await new Promise((done) => setTimeout(done, 0));
              }),
            );
          })
        : Promise.resolve(new Response("{}", { status: 404 })),
    );
    const onSessionsChanged = vi.fn(async () => undefined);
    const page = (shown?: SessionDto, catalog: ChatModelsResponse | null = null) => (
      <MemoryRouter>
        <ChatPage
          sessionId={ID}
          initialCatalog={catalog}
          listed={shown}
          onSessionsChanged={onSessionsChanged}
          onUnauthorized={signedOut}
        />
      </MemoryRouter>
    );
    const { rerender } = render(page(listed));
    return {
      looks,
      onSessionsChanged,
      again: (shown?: SessionDto) => rerender(page(shown, CATALOG)),
    };
  }
  const live = (agent: string) => act(() => view.onLiveState?.({ agent, connection: "connected" }));
  const connection = (status: "connected" | "reconnecting" | "disconnected") =>
    act(() => view.onStatus?.(status));
  const header = () => screen.getByRole("status").textContent;

  it("asks for the session once when it is opened", async () => {
    const { looks, again } = open();
    connection("connected");
    live("idle");
    // The models come later than the page.
    again();
    await looks[0]!(session());
    expect(looks).toHaveLength(1);
  });

  it("asks once for an ended chat too, whose connection closes again", async () => {
    const { looks } = open();
    connection("connected");
    await looks[0]!(session({ status: "ended" }));
    connection("disconnected");
    expect(looks).toHaveLength(1);
  });

  it("asks again after a reconnect, at the end of a turn and when the chat ends", async () => {
    const { looks } = open();
    connection("connected");
    await looks[0]!(session());
    connection("reconnecting");
    connection("connected");
    expect(looks).toHaveLength(3);
    act(() => view.onTurnFinished?.());
    expect(looks).toHaveLength(4);
    connection("disconnected");
    expect(looks).toHaveLength(5);
  });

  it("drops an answer that comes after a newer one", async () => {
    const { looks } = open();
    act(() => view.onTurnFinished?.());
    await looks[1]!(session({ title: "New name" }));
    await looks[0]!(session({ title: "Old name" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("New name");
  });

  it("drops an answer asked for before the owner did something", async () => {
    const { looks } = open();
    await looks[0]!(session());
    act(() => view.onTurnFinished?.());
    act(() => view.onWorkStopped?.(session({ title: "After the stop" })));
    await looks[1]!(session({ title: "Before the stop" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("After the stop");
  });

  it("says the same as the lists", async () => {
    const { looks } = open();
    await looks[0]!(session());
    for (const agent_state of ["waiting", "working", "idle", "starting"] as const) {
      live(agent_state);
      expect(header()).toBe(chatState(session({ agent_state })).label);
    }
    live("error");
    expect(header()).toBe("Error");
  });

  it("has the lists read again when they are behind, and only then", async () => {
    const { onSessionsChanged, again } = open(session({ agent_state: "idle" }));
    // What it says before its history arrives.
    live("starting");
    live("idle");
    expect(onSessionsChanged).not.toHaveBeenCalled();
    live("working");
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
    again(session({ agent_state: "working" }));
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
    live("waiting");
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
  });
});
