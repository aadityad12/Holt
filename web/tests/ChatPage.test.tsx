// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { stubPhone } from "./fixtures/phone.js";

vi.mock("../src/components/ChatView.js", () => ({
  ChatView: ({ sessionId, notice }: { sessionId: string; notice?: string }) => (
    <div data-testid="chat-view" data-session={sessionId} data-notice={notice ?? ""} />
  ),
}));

vi.mock("../src/terminal/TerminalView.js", () => ({
  TerminalView: () => <div data-testid="terminal" />,
}));

const ID = "holt-0123abcd";

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function makeSession(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    key: "acme/widget#42",
    slug: "acme__widget__42",
    repo: "acme/widget",
    mode: "pair",
    kind: "chat",
    provider: "claude",
    model: "opus",
    effort: "high",
    title: null,
    tmux_name: ID,
    status: "running",
    started_at: "2026-12-01T00:00:00.000Z",
    agent_started_at: "2026-12-01T00:00:05.000Z",
    ended_at: null,
    exit_code: null,
    end_reason: null,
    started_by: "owner:phone",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 1,
    ...over,
  };
}

function stubServer(opts: { ownerShellEnabled?: boolean; over?: Record<string, unknown> } = {}) {
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) as unknown });
      return Promise.resolve(
        answer(200, {
          session: makeSession({ status: "ended", ended_at: "2026-12-01T00:05:00.000Z" }),
        }),
      );
    }
    if (url === `/api/sessions/${ID}`) {
      return Promise.resolve(
        answer(200, {
          session: makeSession(opts.over),
          owner_shell_enabled: opts.ownerShellEnabled ?? false,
        }),
      );
    }
    if (url === "/api/scout/item/acme__widget__42") {
      return Promise.resolve(
        answer(200, {
          item: {
            key: "acme/widget#42",
            slug: "acme__widget__42",
            headline: "Fix empty list crash in loader",
            briefing: { summary: "Crashes when input is empty.", mode: "pair" },
          },
          sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
        }),
      );
    }
    if (url === `/api/usage/session/${ID}`) {
      return Promise.resolve(
        answer(200, {
          session_id: ID,
          disclaimer: "API-equivalent estimate.",
          prices: { version: 1, hash: "abc123456789", newest_checked: "2026-12-17", stale: false },
          summary: {
            input_tokens: 10000,
            cache_read_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            output_tokens: 2500,
            reasoning_tokens: 0,
            web_search_requests: 0,
            total_tokens: 12500,
            cost_usd: 0.14,
            known_count: 2,
            unknown_count: 1,
          },
          skipped: { unparsed: 0, unknown_shape: 0 },
          by_model: [],
        }),
      );
    }
    if (url === "/api/chat/models") {
      return Promise.resolve(answer(200, { providers: [], last_choice: null }));
    }
    return new Promise<Response>(() => undefined);
  });
  return { posts };
}

const never = () => new Promise<never>(() => undefined);
const noSessions = async () => ({ sessions: [], providers: [], max_sessions: 2 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ChatPage on a phone", () => {
  it("has Publish and the briefing in its menu, and each closes on the back gesture", async () => {
    const { watchers } = stubPhone();
    stubServer({ over: { project: { id: "p1", name: "acme/widget", repo: "acme/widget" } } });
    render(
      <App
        initialEntries={[`/work/${ID}/chat`]}
        loadStatus={never}
        loadScout={never}
        loadSessions={noSessions}
      />,
    );
    await screen.findByRole("heading", { name: "Fix empty list crash in loader" });
    // Not one of Scout's listed chats: it leads back to Chat, and has the room of the bar.
    expect(await screen.findByRole("link", { name: "Back to work" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Publish…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Briefing" })).toBeNull();

    const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    const back = () => act(() => watchers.at(-1)!.onclose?.());
    openMenu();
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items.slice(0, 3)).toEqual(["Publish…", "Briefing", "New chat in this project"]);
    expect(
      screen.getByRole("menuitem", { name: "New chat in this project" }).getAttribute("href"),
    ).toBe("/new?project=p1");
    back();
    expect(screen.queryByRole("menu")).toBeNull();

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Briefing" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(await screen.findByText("Crashes when input is empty.")).toBeTruthy();
    back();
    expect(screen.queryByText("Crashes when input is empty.")).toBeNull();

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Publish…" }));
    expect(screen.getByRole("dialog", { name: "Publish" })).toBeTruthy();
    back();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ChatPage (/work/:id/chat)", () => {
  it("leads from a helper back to the chat that started it", async () => {
    stubServer({ over: { parent_id: "holt-0a1b2c3d" } });
    render(
      <App
        initialEntries={[`/work/${ID}/chat`]}
        loadStatus={never}
        loadScout={never}
        loadSessions={noSessions}
      />,
    );
    const back = await screen.findByRole("link", { name: "Helper of another chat" });
    expect(back.getAttribute("href")).toBe("/work/holt-0a1b2c3d/chat");
  });

  it("renders slim header with title, GitHub issue link, collapsible briefing, and actions menu without Owner shell when disabled", async () => {
    const server = stubServer({ ownerShellEnabled: false });
    render(
      <App
        initialEntries={[`/work/${ID}/chat`]}
        loadStatus={never}
        loadScout={never}
        loadSessions={noSessions}
      />,
    );

    // Not one of Scout's listed chats: it is in Chat.
    await screen.findByRole("complementary", { name: "Chat" });
    // Pick title and GitHub issue link in slim header
    expect(
      await screen.findByRole("heading", { name: "Fix empty list crash in loader" }),
    ).toBeTruthy();
    const issueLink = screen.getByRole("link", { name: "acme/widget#42" });
    expect(issueLink.getAttribute("href")).toBe("https://github.com/acme/widget/issues/42");

    // The conversation is mounted directly, without the old session card and tabs.
    expect(screen.getByTestId("chat-view").getAttribute("data-session")).toBe(ID);
    expect(screen.getByTestId("chat-view").getAttribute("data-notice")).toContain(
      "You write every post",
    );
    expect(screen.queryByRole("tab", { name: "Owner shell" })).toBeNull();

    // Briefing starts closed on narrow viewport (matchMedia absent in jsdom) and toggles open
    expect(screen.queryByRole("complementary", { name: "Briefing" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Briefing" }));
    expect(await screen.findByRole("complementary", { name: "Briefing" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close briefing" }));
    expect(screen.queryByRole("complementary", { name: "Briefing" })).toBeNull();

    // Publish needs no menu; it opens from the header.
    fireEvent.click(screen.getByRole("button", { name: "Publish…" }));
    expect(screen.getByRole("dialog", { name: "Publish" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Actions menu holds Stop, Drop, Clean up, usage, and omits Owner shell when disabled
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    expect((await screen.findByTestId("work-usage-line")).textContent).toContain(
      "plus 1 message with unknown price",
    );
    expect(screen.getByRole("menuitem", { name: "Stop session" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Drop it" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Clean up…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Owner shell" })).toBeNull();
    expect(screen.getByTestId("work-usage-line").textContent).toContain("12,500 tokens");

    // Stop action posts to /api/sessions/:id/stop
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop session" }));
    await waitFor(() => {
      expect(server.posts).toEqual([{ url: `/api/sessions/${ID}/stop`, body: {} }]);
    });
  });

  it("shows Owner shell in the menu only when owner_shell_enabled is true", async () => {
    stubServer({ ownerShellEnabled: true });
    render(<App initialEntries={[`/work/${ID}/chat`]} loadStatus={never} loadScout={never} />);
    await screen.findByRole("heading", { name: "Fix empty list crash in loader" });
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    expect(screen.getByRole("menuitem", { name: "Owner shell" })).toBeTruthy();
  });

  it("asks before it drops the item", async () => {
    const server = stubServer();
    render(<App initialEntries={[`/work/${ID}/chat`]} loadStatus={never} loadScout={never} />);
    await screen.findByRole("heading", { name: "Fix empty list crash in loader" });
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Drop it" }));
    expect(server.posts).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm drop" }));
    await waitFor(() => {
      expect(server.posts).toEqual([
        { url: "/api/actions", body: { key: "acme/widget#42", action: "unpair" } },
      ]);
    });
  });

  it("opens Clean up as a dialog that Escape closes", async () => {
    stubServer();
    render(<App initialEntries={[`/work/${ID}/chat`]} loadStatus={never} loadScout={never} />);
    await screen.findByRole("heading", { name: "Fix empty list crash in loader" });
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Clean up…" }));
    expect(screen.getByRole("dialog", { name: "Clean up" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the assigned experiment arm and prefills task_kind in Clean up", async () => {
    stubServer({
      over: {
        task_kind: "docs",
        experiment: {
          experiment_id: 2,
          experiment_name: "Sonnet vs Opus",
          arm_id: 11,
          arm_slot: 1,
          variable: "model",
          provider: "claude",
          model: "opus",
          setting_changed: false,
        },
      },
    });
    // Include evaluation_task_kinds in session response.
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await originalFetch(url, init);
      if (url === `/api/sessions/${ID}` && (init?.method ?? "GET") === "GET") {
        const data = (await response.json()) as Record<string, unknown>;
        return answer(200, { ...data, evaluation_task_kinds: ["docs", "bugfix"] });
      }
      return response;
    });
    render(<App initialEntries={[`/work/${ID}/chat`]} loadStatus={never} loadScout={never} />);
    await screen.findByRole("heading", { name: "Fix empty list crash in loader" });
    expect(screen.getByText("Arm B")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Session menu" }));
    expect(screen.getByTestId("session-experiment").textContent).toContain("Sonnet vs Opus");
    expect(screen.getByTestId("session-experiment").textContent).toContain("Claude / opus");
    fireEvent.click(screen.getByRole("menuitem", { name: "Clean up…" }));
    const select = screen.getByLabelText("Task kind") as HTMLSelectElement;
    expect(select.value).toBe("docs");
  });

  it("sends a terminal session on to its terminal page", async () => {
    stubServer({ over: { kind: "terminal" } });
    render(<App initialEntries={[`/work/${ID}/chat`]} loadStatus={never} loadScout={never} />);
    expect(await screen.findByTestId("terminal")).toBeTruthy();
    expect(screen.queryByTestId("chat-view")).toBeNull();
  });
});
