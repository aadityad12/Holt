// The permission of a chat: what the control says and sends, in New chat and in a running one.
// @vitest-environment jsdom
import type { ChatModelsResponse, ChatServerMessage, ProjectDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatView, type ChatViewProps } from "../src/components/ChatView.js";
import { NewChatPage } from "../src/components/NewChatPage.js";
import { PermissionPicker } from "../src/components/PermissionPicker.js";

const ID = "holt-0123abcd";
const CATALOG: ChatModelsResponse = {
  last_choice: { provider: "codex", model: "default", effort: null },
  providers: [
    {
      provider: "codex",
      label: "Codex",
      source: "config",
      default_model: "default",
      default_effort: null,
      models: [{ id: "default", display_name: "Codex default", supported_efforts: [] }],
    },
  ],
};

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const control = () => screen.getByRole<HTMLButtonElement>("button", { name: /^Choose permission/ });
const shown = () => control().getAttribute("aria-label");
const pick = (name: string) => {
  fireEvent.click(control());
  fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${name}`) }));
};

/** Answers every request with what `answer` says and returns what was sent. */
function serve(answer: (method: string, url: string) => [number, unknown]) {
  const sent: { method: string; url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") sent.push({ method, url, body: JSON.parse(String(init?.body)) });
    const [status, body] = answer(method, url);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return sent;
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the control", () => {
  const show = (fullProblem?: string) => {
    const onSelect = vi.fn();
    render(
      <PermissionPicker level="edit" mode="draft" fullProblem={fullProblem} onSelect={onSelect} />,
    );
    return onSelect;
  };

  it("names each level, says what it means, and gives the focus back", () => {
    const onSelect = show();
    expect(shown()).toBe("Choose permission: Can edit");
    fireEvent.click(control());
    const list = screen.getByRole("listbox", { name: "Permission" });
    const options = within(list).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringMatching(/^Read only.*Changes nothing/),
      expect.stringMatching(/^Can edit.*Asks you/),
      expect.stringMatching(/^Full access.*Pushing and posting to GitHub stay blocked/),
    ]);
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[2]);
    fireEvent.click(options[2]!);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("full");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(control());
  });

  it("asks for nothing when the same level is picked or Escape is pressed", () => {
    const onSelect = show();
    pick("Can edit");
    fireEvent.click(control());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(control());
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("says why Full access is not available, also to a keyboard, and does not take it", () => {
    const onSelect = show("Not available: you write the code in this project.");
    fireEvent.click(control());
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    const full = document.activeElement!;
    expect(full.textContent).toMatch(/^Full accessNot available: you write the code/);
    expect(full.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(full);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("a running chat", () => {
  async function open(session: ChatViewProps["session"], state?: object, status = "working") {
    let socket: { onmessage: ((event: { data: unknown }) => void) | null } | undefined;
    render(
      <ChatView
        sessionId={ID}
        session={session ?? null}
        socketFactory={() => {
          const made = {
            binaryType: "blob",
            readyState: 1,
            onopen: null,
            onmessage: null as ((event: { data: unknown }) => void) | null,
            onclose: null,
            onerror: null,
            send: vi.fn(),
            close: vi.fn(),
          };
          socket = made;
          return made as never;
        }}
      />,
    );
    const say = (message: ChatServerMessage) =>
      act(() => socket?.onmessage?.({ data: JSON.stringify(message) }));
    say({
      type: "replay",
      session_id: ID,
      events: [],
      status,
      queued_count: 0,
      model_state: { active: CATALOG.last_choice!, pending: null, providers: CATALOG.providers },
      ...(state === undefined ? {} : { permission: state as never }),
    });
    await settle();
    return say;
  }
  const CHAT = { key: null, mode: "draft", permission: "edit" } as const;

  it("asks the server, in the middle of a turn, and shows what the server says", async () => {
    const sent = serve(() => [200, { permission: "full", next_turn: false }]);
    const say = await open(CHAT, { permission: "edit", next_turn: false });
    pick("Full access");
    await settle();
    expect(sent).toEqual([
      { method: "PUT", url: `/api/sessions/${ID}/permission`, body: { permission: "full" } },
    ]);
    expect(shown()).toBe("Choose permission: Can edit");
    say({ type: "permission", state: { permission: "full", next_turn: false } });
    expect(shown()).toBe("Choose permission: Full access");
    expect(screen.queryByTestId("permission-pending-note")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says so when the provider changes only with the next reply", async () => {
    const say = await open(CHAT, { permission: "read", next_turn: true });
    expect(screen.getByTestId("permission-pending-note").textContent).toBe(
      "Read only starts with the next reply. Codex cannot change it during this one; press Stop to end it now.",
    );
    say({ type: "permission", state: { permission: "read", next_turn: false } });
    expect(screen.queryByTestId("permission-pending-note")).toBeNull();
  });

  it("shows why the server refused, and stays where it was", async () => {
    serve(() => [409, { error: "the chat has ended" }]);
    await open(CHAT, { permission: "edit", next_turn: false });
    pick("Read only");
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("the chat has ended");
    expect(shown()).toBe("Choose permission: Can edit");
  });

  it.each([
    { key: "o/r#1", mode: "own", permission: "edit" },
    { key: null, mode: "own", permission: "edit" },
  ] as const)("does not offer Full access to %j", async (session) => {
    const sent = serve(() => [200, {}]);
    await open(session, { permission: "edit", next_turn: false });
    pick("Full access");
    await settle();
    expect(screen.getByRole("option", { name: /^Full access/ }).textContent).toMatch(
      /you write the code/,
    );
    expect(sent).toEqual([]);
  });

  it.each([
    { key: "o/r#1", mode: "draft", permission: "edit" },
    { key: "o/r#1", mode: "pair", permission: "edit" },
    { key: null, mode: "pair", permission: "edit" },
  ] as const)("offers Full access to %j", async (session) => {
    const sent = serve(() => [200, { permission: "full", next_turn: false }]);
    await open(session, { permission: "edit", next_turn: false });
    pick("Full access");
    await settle();
    expect(sent.map(({ body }) => body)).toEqual([{ permission: "full" }]);
  });

  it("shows no level that nobody told it", async () => {
    await open({ key: null, mode: "draft" });
    expect(screen.queryByRole("button", { name: /^Choose permission/ })).toBeNull();
  });
});

describe("a new chat", () => {
  const project = (id: string, more: Partial<ProjectDto>): ProjectDto => ({
    id,
    name: id,
    repo: null,
    dir: `/srv/agent/oss-contrib/${id}`,
    created_at: "2026-12-01T00:00:00.000Z",
    ...more,
  });
  const MINE = project("project-00000001", {
    repo: "me/app",
    chat_mode: "draft",
    default_permission: "full",
  });
  const THEIRS = project("project-00000002", {
    repo: "o/r",
    chat_mode: "draft",
    default_permission: "read",
  });
  const OWN = project("project-00000003", {
    repo: "me/own",
    chat_mode: "own",
    default_permission: "edit",
  });
  const UNKNOWN = project("project-00000004", { repo: "me/new", chat_mode: null });

  async function open() {
    const sent = serve((method) =>
      method === "GET"
        ? [200, { projects: [MINE, THEIRS, OWN, UNKNOWN] }]
        : [502, { error: "The chat runner is unavailable." }],
    );
    render(
      <MemoryRouter initialEntries={["/new"]}>
        <NewChatPage
          catalog={CATALOG}
          onPreference={() => undefined}
          onStarted={async () => undefined}
          onUnauthorized={() => undefined}
        />
      </MemoryRouter>,
    );
    await settle();
    return sent;
  }
  const choose = (id: string) =>
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: id } });
  const send = async () => {
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle();
  };

  it("starts where the project says, and keeps a choice for that project only", async () => {
    await open();
    expect(shown()).toMatch(/Full access$/);
    pick("Can edit");
    expect(shown()).toMatch(/Can edit$/);
    choose(THEIRS.id);
    expect(shown()).toMatch(/Read only$/);
    expect(screen.getByText(/o\/r is not known to be your own repository/)).toBeTruthy();
    choose(MINE.id);
    expect(shown()).toMatch(/Full access$/);
    choose(UNKNOWN.id);
    expect(shown()).toMatch(/Read only$/);
  });

  it("does not offer Full access where the project's rules forbid it", async () => {
    await open();
    for (const [id, why] of [
      [OWN.id, /you write the code/],
      [UNKNOWN.id, /does not know the rules/],
    ] as const) {
      choose(id);
      fireEvent.click(control());
      const full = screen.getByRole("option", { name: /^Full access/ });
      expect(full.getAttribute("aria-disabled")).toBe("true");
      expect(full.textContent).toMatch(why);
      fireEvent.click(control());
    }
  });

  it("sends the level, as another request when it changed, and never remembers it", async () => {
    const sent = await open();
    pick("Can edit");
    await send();
    await send();
    pick("Read only");
    await send();
    const levels = sent.map(({ body }) => body["permission"]);
    expect(levels).toEqual(["edit", "edit", "read"]);
    const ids = sent.map(({ body }) => body["request_id"]);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(JSON.stringify({ ...window.localStorage })).not.toMatch(/edit|permission/i);
    cleanup();
    await open();
    expect(shown()).toMatch(/Full access$/);
  });
});
