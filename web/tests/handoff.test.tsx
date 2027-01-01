// @vitest-environment jsdom
/** What a pull request puts into a chat that exists: the words, the file and what the chat may do. */
import type { PullDto, SessionDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatPage } from "../src/components/ChatPage.js";
import { ChatView, type InsertedDraft } from "../src/components/ChatView.js";
import { canGoOn, handoffOf, startHandoff } from "../src/pulls/handoff.js";
import { chatOfPull } from "../src/scout/repos.js";
import type { SocketLike } from "../src/terminal/connection.js";

const ID = "holt-0123abcd";
const session = (over: Partial<SessionDto> = {}): SessionDto => ({
  id: ID,
  key: null,
  slug: null,
  repo: null,
  title: "Widget work",
  mode: "pair",
  kind: "chat",
  provider: "claude",
  permission: "edit",
  tmux_name: ID,
  status: "running",
  started_at: "2026-12-01T00:00:00.000Z",
  agent_started_at: null,
  ended_at: null,
  exit_code: null,
  end_reason: null,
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

/** Answers like the server, and keeps what was asked, in order. */
function server(permission: [number, unknown] = [200, { permission: "read", next_turn: false }]) {
  const calls: { call: string; body: unknown; chat?: string | undefined }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const call = `${init?.method ?? "GET"} ${url}`;
    if (init?.method !== undefined && init.method !== "GET") {
      calls.push({
        call,
        body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : "file",
        chat: (init.headers as Record<string, string>)["X-Attachment-Session"],
      });
    }
    const [status, body]: [number, unknown] = url.endsWith("/permission")
      ? permission
      : url.startsWith("/api/chat/attachments")
        ? [
            201,
            {
              attachment: {
                id: "att_0123456789abcdef01234567",
                name: "pull-request-12.txt",
                media_type: "text/plain",
                kind: "text",
                size_bytes: 8,
              },
            },
          ]
        : url.endsWith("/messages")
          ? [202, { ok: true, queued: false }]
          : url === `/api/sessions/${ID}` || url.endsWith("/continue")
            ? [200, { session: session(), owner_shell_enabled: false }]
            : [404, { error: "not here" }];
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return calls;
}

let serial = 0;
const task = (over: Partial<InsertedDraft> = {}): InsertedDraft => ({
  id: (serial += 1),
  text: `Draft it (${serial}).`,
  file: { name: "pull-request-12.txt", text: "MATERIAL" },
  level: "read",
  ...over,
});

function chat(shown: SessionDto, first: InsertedDraft | null) {
  const sockets: Socket[] = [];
  const socketFactory = () => {
    const socket = new Socket();
    sockets.push(socket);
    return socket;
  };
  const view = (insertDraft: InsertedDraft | null) => (
    <MemoryRouter>
      <ChatView
        sessionId={ID}
        session={shown}
        insertDraft={insertDraft}
        socketFactory={socketFactory}
      />
    </MemoryRouter>
  );
  const { rerender } = render(view(first));
  return { sockets, insert: (next: InsertedDraft) => rerender(view(next)) };
}
const field = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const sendButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
const attached = () => screen.findByText("pull-request-12.txt");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe("a task of a pull request in a chat that exists", () => {
  it("is put in with its file, and lowers the chat before it is sent", async () => {
    const calls = server();
    const { sockets } = chat(session(), task({ text: "Draft it." }));
    act(() => sockets[0]!.replay("idle"));
    await attached();
    expect(field().value).toBe("Draft it.");
    expect(screen.getByText(/This message switches the chat to Read only/)).toBeTruthy();
    expect(calls.filter(({ call }) => call.endsWith("/permission"))).toEqual([]);
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(field().value).toBe(""));
    expect(calls.map(({ call }) => call.replace(/\?.*/, ""))).toEqual([
      "POST /api/chat/attachments",
      `PUT /api/sessions/${ID}/permission`,
      `POST /api/sessions/${ID}/messages`,
    ]);
    expect(calls[0]!.chat).toBe(ID);
    expect(calls[1]!.body).toEqual({ permission: "read" });
    expect(calls[2]!.body).toMatchObject({
      text: "Draft it.",
      attachment_ids: ["att_0123456789abcdef01234567"],
    });
    expect(sockets[0]!.send).not.toHaveBeenCalled();
  });

  it("is not sent when the chat could not be lowered, also without a file", async () => {
    const calls = server([503, { error: "could not change it" }]);
    const { sockets } = chat(session(), task({ text: "Draft it.", file: undefined }));
    act(() => sockets[0]!.replay("idle"));
    fireEvent.click(sendButton());
    await screen.findByRole("alert");
    expect(field().value).toBe("Draft it.");
    expect(calls.map(({ call }) => call)).toEqual([`PUT /api/sessions/${ID}/permission`]);
    expect(sockets[0]!.send).not.toHaveBeenCalled();
  });

  it("keeps its level and its file with the draft until it is sent", async () => {
    const calls = server();
    const first = chat(session({ permission: "full" }), task({ text: "Draft it." }));
    act(() => first.sockets[0]!.replay("idle"));
    await attached();
    cleanup();
    calls.length = 0;

    const again = chat(session({ permission: "full" }), null);
    act(() => again.sockets[0]!.replay("idle"));
    await attached();
    expect(field().value).toBe("Draft it.");
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(field().value).toBe(""));
    expect(calls.map(({ call }) => call)).toEqual([
      "POST /api/chat/attachments",
      `PUT /api/sessions/${ID}/permission`,
      `POST /api/sessions/${ID}/messages`,
    ]);
    cleanup();

    const later = chat(session({ permission: "full" }), null);
    act(() => later.sockets[0]!.replay("idle"));
    expect(screen.queryByText(/switches the chat/)).toBeNull();
    expect(screen.queryByText("pull-request-12.txt")).toBeNull();
  });

  it("waits while the agent is at work, for that keeps what it was allowed", async () => {
    server();
    const { sockets } = chat(session(), task());
    act(() => sockets[0]!.replay("working"));
    await attached();
    expect(screen.getByText(/Send this once it is done/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Queue" }).disabled).toBe(true);
  });

  it("wakes an ended chat, then lowers it, then sends", async () => {
    const calls = server();
    const { sockets } = chat(session({ status: "ended", end_reason: "idle" }), task());
    act(() => sockets[0]!.end());
    await attached();
    fireEvent.click(sendButton());
    await waitFor(() => expect(calls).toHaveLength(4));
    // The server takes no file for a chat that has ended.
    expect(calls[0]!.chat).toBeUndefined();
    expect(calls.map(({ call }) => call)).toEqual([
      "POST /api/chat/attachments",
      `POST /api/sessions/${ID}/continue`,
      `PUT /api/sessions/${ID}/permission`,
      `POST /api/sessions/${ID}/messages`,
    ]);
  });

  it("keeps its level and its file when another chat has to be stopped first", async () => {
    const other = session({ id: "holt-00000002", title: "Other" });
    const calls = server();
    const answered = globalThis.fetch;
    let busy = true;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status });
      if (url.endsWith(`${other.id}/stop`)) {
        busy = false;
        return json(200, { session: { ...other, status: "ended" } });
      }
      return busy && url.endsWith("/continue")
        ? json(409, { error: "another chat is working in this folder", blockers: [other] })
        : answered(url, init);
    });
    const { sockets } = chat(session({ status: "ended", end_reason: "idle" }), task());
    const text = field().value;
    act(() => sockets[0]!.end());
    await attached();
    fireEvent.click(sendButton());
    fireEvent.click(await screen.findByRole("button", { name: "Stop and continue: Other" }));
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls.map(({ call }) => call)).toEqual([
      "POST /api/chat/attachments",
      `POST /api/sessions/${ID}/continue`,
      `PUT /api/sessions/${ID}/permission`,
      `POST /api/sessions/${ID}/messages`,
    ]);
    expect(calls[2]!.body).toEqual({ permission: "read" });
    expect(calls[3]!.body).toMatchObject({
      text,
      attachment_ids: ["att_0123456789abcdef01234567"],
    });
  });

  it.each([
    ["raises Read only to what the work may have", "own", "read", /switches the chat to Can edit/],
    ["keeps what the owner chose for the work", "pair", "edit", null],
  ] as const)("%s", async (_name, mode, permission, note) => {
    server();
    const { sockets } = chat(session({ mode, permission }), task({ level: "full" }));
    act(() => sockets[0]!.replay("idle"));
    await attached();
    if (note === null) expect(screen.queryByText(/switches the chat/)).toBeNull();
    else expect(screen.getByText(note)).toBeTruthy();
  });

  it("takes the place of one that was not touched, and of its file", async () => {
    server();
    const { sockets, insert } = chat(session(), task({ text: "Draft it." }));
    act(() => sockets[0]!.replay("idle"));
    await attached();
    insert(task({ text: "Fix it.", level: "full" }));
    await waitFor(() => expect(field().value).toBe("Fix it."));
    expect(await screen.findAllByText("pull-request-12.txt")).toHaveLength(1);
    expect(screen.queryByText(/switches the chat/)).toBeNull();
    fireEvent.change(field(), { target: { value: "My own words." } });
    insert(task({ text: "Draft it again." }));
    await waitFor(() => expect(field().value).toBe("My own words.\n\nDraft it again."));
  });
});

it("is taken from the page that led here once", async () => {
  vi.stubGlobal("WebSocket", Socket);
  server();
  let state: unknown = "unset";
  function Where() {
    state = useLocation().state;
    return null;
  }
  const handoff = { key: "octo/widgets#12", number: 12, message: "Draft it.", level: "read" };
  render(
    <MemoryRouter initialEntries={[{ pathname: `/work/${ID}/chat`, state: { handoff } }]}>
      <ChatPage sessionId={ID} onUnauthorized={() => undefined} />
      <Where />
    </MemoryRouter>,
  );
  await waitFor(() => expect(field().value).toBe("Draft it."));
  expect(state).toBeNull();
});

it("opens no chat for somebody who went elsewhere while the project was cloned", async () => {
  let cloned: (answer: Response) => void = () => undefined;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (cloned = resolve)));
  const navigate = vi.fn();
  const handoff = { key: "octo/widgets#12", number: 12, message: "Do it." };
  const started = startHandoff({ repo: "octo/widgets" }, handoff, navigate);
  window.history.pushState(null, "", "/usage");
  cloned(
    Response.json({
      projects: [
        {
          id: "project-00000001",
          name: "Widgets",
          repo: "octo/widgets",
          dir: "/srv/widgets",
          created_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    }),
  );
  await started;
  expect(navigate).not.toHaveBeenCalled();
});

it("accepts only a handoff of the right shape from the browser", () => {
  const good = { key: "a/b#1", number: 1, message: "Do it." };
  for (const bad of [null, "x", {}, { ...good, number: "1" }, { ...good, message: 3 }]) {
    expect(handoffOf(bad)).toBeNull();
  }
  expect(handoffOf({ ...good, level: "root", material: 3, title: {} })).toEqual({
    ...good,
    level: undefined,
    material: undefined,
    title: undefined,
  });
});

it("goes on only where a message can still be sent, and prefers what is under way", () => {
  expect(canGoOn(session())).toBe(true);
  expect(canGoOn(session({ status: "ended" }))).toBe(true);
  expect(canGoOn(session({ status: "ended", can_continue: false }))).toBe(false);
  expect(canGoOn(session({ status: "ended", folder_busy: true }))).toBe(false);
  expect(canGoOn(session({ kind: "terminal" }))).toBe(false);
  expect(canGoOn(session({ parent_id: "holt-00000009" }))).toBe(false);
  const dead = session({ id: "holt-00000001", status: "ended", can_continue: false });
  const ended = session({ id: "holt-00000002", status: "ended" });
  const running = session({ id: "holt-00000003" });
  const of = (chats: string[]) =>
    chatOfPull({ key: "a/b#1", item_key: null, chats } as unknown as PullDto, all)?.id;
  const chats = [dead.id, ended.id, running.id];
  const all = [dead, ended, running];
  expect(of(chats)).toBe(running.id);
  expect(of(chats.slice(0, 2))).toBe(ended.id);
});
