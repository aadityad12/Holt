// @vitest-environment jsdom
/** What the owner sees of work that Holt paused, and of a chat that ended to free its memory. */
import type { PauseReason, SessionDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "../src/components/ChatPage.js";
import { ChatView } from "../src/components/ChatView.js";
import { LimitsPage } from "../src/components/LimitsPage.js";
import { PrimaryNav } from "../src/components/PrimaryNav.js";
import { needsOwner } from "../src/components/session-status.js";
import { WorkSessionsList } from "../src/components/WorkSessionsList.js";
import { activeSessionForKey } from "../src/pick-helpers.js";
import type { SocketLike } from "../src/terminal/connection.js";

const ID = "holt-0123abcd";
const at = "2026-12-01T00:30:00.000Z";

const session = (over: Partial<SessionDto> = {}): SessionDto => ({
  id: ID,
  key: "o/r#7",
  slug: "o__r__7",
  repo: "o/r",
  title: null,
  mode: "pair",
  kind: "chat",
  provider: "claude",
  permission: "edit",
  tmux_name: ID,
  status: "ended",
  started_at: "2026-12-01T00:00:00.000Z",
  agent_started_at: null,
  ended_at: at,
  exit_code: null,
  end_reason: "paused",
  can_continue: true,
  paused: null,
  started_by: "owner:phone",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
  ...over,
});
const paused = (reason: PauseReason, over: Partial<SessionDto> = {}): SessionDto =>
  session({ paused: { reason, at }, ...over });

class Socket implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send = vi.fn();
  close(): void {
    this.readyState = 3;
  }
  replay(status: string): void {
    this.onmessage?.({
      data: JSON.stringify({
        type: "replay",
        session_id: ID,
        events: [],
        status,
        queued_count: 0,
      }),
    });
  }
  end(): void {
    this.replay("ended");
    this.onclose?.({ code: 4410, reason: "session ended" });
  }
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** Answers every request with what `reply` says, and keeps what was asked. */
function server(reply: (call: Call) => [number, unknown]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = {
        method: init?.method ?? "GET",
        url,
        body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
      };
      calls.push(call);
      const [status, body] = reply(call);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

function chat(shown: SessionDto) {
  const sockets: Socket[] = [];
  const onContinued = vi.fn();
  render(
    <MemoryRouter>
      <ChatView
        sessionId={ID}
        session={shown}
        onContinued={onContinued}
        socketFactory={() => {
          const socket = new Socket();
          sockets.push(socket);
          return socket;
        }}
      />
    </MemoryRouter>,
  );
  return { sockets, onContinued };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a paused chat", () => {
  it.each([
    ["approval", /Nobody answered the agent in time/],
    ["quota", /close to its limit/],
    ["time", /Nobody watched for a long time/],
    ["restart", /Holt restarted/],
  ] as const)("says why (%s) and goes on with one button", async (reason, text) => {
    const calls = server(() => [200, { session: session({ status: "running" }) }]);
    const { sockets, onContinued } = chat(paused(reason));
    act(() => sockets[0]!.end());
    expect(screen.getByText(text)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    expect(calls).toEqual([
      { method: "POST", url: `/api/sessions/${ID}/continue`, body: { go_on: true } },
    ]);
    expect(onContinued).toHaveBeenCalledTimes(1);
  });

  it("shows the same while its agent still runs, and keeps the socket", async () => {
    server(() => [200, { session: session({ status: "running" }) }]);
    const { sockets, onContinued } = chat(paused("approval", { status: "running" }));
    act(() => sockets[0]!.replay("idle"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onContinued).toHaveBeenCalled());
    expect(sockets).toHaveLength(1);
  });

  it("says why it could not go on, and can be tried again", async () => {
    server(() => [429, { error: "3 sessions are active already; stop one first" }]);
    const { sockets } = chat(paused("quota"));
    act(() => sockets[0]!.end());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toContain("stop one first");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue" }).disabled).toBe(
      false,
    );
    expect(sockets).toHaveLength(1);
  });

  it("goes on with a message instead, without the turn that was cut short", async () => {
    const calls = server(({ url }) =>
      url.endsWith("/continue")
        ? [200, { session: session({ status: "running" }) }]
        : [202, { ok: true, queued: false }],
    );
    const { sockets } = chat(paused("quota"));
    act(() => sockets[0]!.end());
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "do this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((call) => call.body)).toEqual([{}, { text: "do this", attachment_ids: [] }]);
  });
});

it("says that an idle chat is off, not paused, and starts it without a message", async () => {
  const calls = server(() => [200, { session: session({ status: "running" }) }]);
  const { sockets } = chat(session({ end_reason: "idle" }));
  act(() => sockets[0]!.end());
  expect(screen.queryByText(/paused/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Start now" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  expect(calls.map((call) => call.body)).toEqual([{}]);
});

describe("the Stop of an alert", () => {
  function open(shown: SessionDto): Call[] {
    vi.stubGlobal("WebSocket", Socket);
    const calls = server(({ method, url }) =>
      method === "POST"
        ? [200, { session: session({ end_reason: "stopped" }) }]
        : url === `/api/sessions/${ID}`
          ? [200, { session: shown }]
          : [404, { error: "not here" }],
    );
    render(
      <MemoryRouter initialEntries={[`/work/${ID}/chat#stop`]}>
        <ChatPage sessionId={ID} onUnauthorized={() => undefined} />
      </MemoryRouter>,
    );
    return calls;
  }
  const posts = (calls: Call[]) => calls.filter(({ method }) => method === "POST");

  it("only opens the question: nothing stops before the owner presses it", async () => {
    const calls = open(session({ key: null, slug: null, status: "running", ended_at: null }));
    const confirm = await screen.findByRole("group", { name: "Confirm stop session" });
    expect(posts(calls)).toEqual([]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm stop" }));
    await waitFor(() =>
      expect(posts(calls).map(({ url }) => url)).toEqual([`/api/sessions/${ID}/stop`]),
    );
  });

  it("asks nothing for a chat that has ended", async () => {
    const calls = open(session({ key: null, slug: null, end_reason: "stopped" }));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await screen.findByText("Ended");
    expect(screen.queryByRole("group", { name: "Confirm stop session" })).toBeNull();
  });
});

describe("a chat that finds no place to go on", () => {
  const posted = (calls: Call[]) => calls.filter(({ method }) => method === "POST");

  it("says what takes it, and goes on once one of those is stopped", async () => {
    const other = session({ id: "holt-00000002", title: "Other", status: "running" });
    let full = true;
    const calls = server(({ url }) => {
      if (url.endsWith(`${other.id}/stop`)) {
        full = false;
        return [200, { session: { ...other, status: "ended" } }];
      }
      return full
        ? [409, { error: "2 sessions are active already", blockers: [other] }]
        : [200, { session: session({ status: "running" }) }];
    });
    const { sockets } = chat(paused("approval"));
    act(() => sockets[0]!.end());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toBe("2 sessions are active already");
    expect(screen.getByRole("link", { name: "Other" }).getAttribute("href")).toBe(
      `/work/${other.id}/chat`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop and continue: Other" }));
    await waitFor(() => expect(posted(calls)).toHaveLength(3));
    expect(posted(calls).map(({ url }) => url)).toEqual([
      `/api/sessions/${ID}/continue`,
      `/api/sessions/${other.id}/stop`,
      `/api/sessions/${ID}/continue`,
    ]);
    expect(posted(calls)[2]!.body, "as it was asked for").toEqual(posted(calls)[0]!.body);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Other" })).toBeNull());
  });
});

describe("in the lists", () => {
  it("puts a paused chat under Waiting for you, and an idle one with the recent ones", () => {
    render(
      <MemoryRouter>
        <WorkSessionsList
          sessions={{
            sessions: [
              paused("approval", { title: "Paused one" }),
              session({ id: "holt-00000002", title: "Idle one", end_reason: "idle" }),
            ],
            providers: [],
            max_sessions: 3,
          }}
          sessionsError={false}
          titles={new Map()}
          onRetry={() => undefined}
        />
      </MemoryRouter>,
    );
    const waiting = screen.getByRole("region", { name: "Waiting for you" });
    expect(within(waiting).getByText("Paused · A request was not answered")).toBeTruthy();
    const recent = screen.getByRole("region", { name: "Recent sessions" });
    expect(within(recent).getByText("Idle")).toBeTruthy();
    expect(within(recent).queryByText("Paused one")).toBeNull();
  });

  it("marks it in the side bar", () => {
    render(
      <MemoryRouter>
        <PrimaryNav
          apps={[]}
          sessions={[
            { id: ID, to: "/x", title: "Fix", state: "paused", label: "Paused", kind: "warn" },
          ]}
          themeSwitch={null}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: /^Fix/ }).textContent).toContain("Paused");
    expect(screen.getByRole("link", { name: "1 waiting for you" })).toBeTruthy();
  });

  it("leads from a pick to its paused or idle chat, and to an active one first", () => {
    const idle = session({ end_reason: "idle" });
    const active = session({ id: "holt-00000002", status: "running" });
    expect(activeSessionForKey("O/R#7", "", [idle])).toBe(idle);
    expect(activeSessionForKey("o/r#7", "", [idle, active])).toBe(active);
    expect(activeSessionForKey("o/r#7", "", [paused("quota")])?.paused?.reason).toBe("quota");
    expect(activeSessionForKey("o/r#7", "", [session({ end_reason: "stopped" })])).toBeUndefined();
    expect(needsOwner(idle)).toBe(false);
  });
});

it("saves the two numbers on the Limits page", async () => {
  const calls = server(({ method }) =>
    method === "PUT"
      ? [200, { saved: true }]
      : [
          200,
          {
            windows: [],
            settings: [],
            unattended: { reserve_percent: 25, alert_hours: 2 },
            monthly: {
              month: "2026-12",
              projection_deferred: true,
              providers: [],
              total: {
                cost_usd: 0,
                unpriced: 0,
                plan_usd: null,
                projected_usd: null,
                ratio: null,
                projected_ratio: null,
              },
            },
          },
        ],
  );
  render(
    <MemoryRouter>
      <LimitsPage onUnauthorized={() => undefined} />
    </MemoryRouter>,
  );
  const reserve = await screen.findByLabelText<HTMLInputElement>("Pause below % left");
  expect(reserve.value).toBe("25");
  fireEvent.change(reserve, { target: { value: "40" } });
  fireEvent.change(screen.getByLabelText("Alert me after hours"), { target: { value: "3" } });
  fireEvent.submit(reserve.closest("form")!);
  await screen.findByText("Saved.");
  expect(calls.find(({ method }) => method === "PUT")).toEqual({
    method: "PUT",
    url: "/api/usage/limits/unattended",
    body: { reserve_percent: 40, alert_hours: 3 },
  });
});
