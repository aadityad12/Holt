// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { stubPhone } from "./fixtures/phone.js";

vi.mock("../src/terminal/TerminalView.js", () => ({
  TerminalView: () => null,
}));

const FIRST = "holt-0123abcd";

const session = (id: string) => ({
  id,
  key: "o/r#7",
  slug: "o__r__7",
  repo: "o/r",
  mode: "draft",
  provider: "claude",
  title: null,
  tmux_name: id,
  status: "ended",
  started_at: "2026-12-01T00:00:00.000Z",
  agent_started_at: null,
  ended_at: "2026-12-01T00:05:00.000Z",
  exit_code: 0,
  end_reason: "stopped",
  started_by: "owner:phone",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
});

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Every request but the cleanup post finds the session; the post waits for `reply`. */
function serve() {
  let reply!: (response: Response) => void;
  const posted: string[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(String(init.body));
      return new Promise<Response>((resolve) => {
        reply = resolve;
      });
    }
    return Promise.resolve(answer(200, { session: session(url.split("/").pop()!) }));
  });
  return { posted, reply: (response: Response) => act(async () => reply(response)) };
}

const never = () => new Promise<never>(() => undefined);

function open(): void {
  render(<App initialEntries={[`/work/${FIRST}`]} loadStatus={never} loadScout={never} />);
}

async function confirmCleanup(): Promise<void> {
  await openCleanup();
  fireEvent.click(screen.getByRole("button", { name: "Confirm clean up" }));
}

/** The header's button shows the clean up card, whose own button asks to confirm. */
async function openCleanup(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: "Clean up…" }));
  fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
}

describe("work page clean up", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("sends the request only once confirmed, and shows why it was refused", async () => {
    const server = serve();
    open();
    await openCleanup();
    expect(server.posted).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm clean up" }));
    expect(server.posted).toEqual(["{}"]);
    await server.reply(answer(409, { error: "uncommitted files" }));
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain(
      "uncommitted files",
    );
  });

  it("cancels attachment deletion without a request and asks again on retry", async () => {
    const server = serve();
    open();
    const warning = { error: "confirm deletion of the attached files for this chat" };
    await confirmCleanup();
    await server.reply(answer(409, warning));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(server.posted).toEqual(["{}"]);
    expect(screen.queryByRole("button", { name: "Delete attached files and clean up" })).toBeNull();

    await confirmCleanup();
    await server.reply(answer(409, warning));
    fireEvent.click(screen.getByRole("button", { name: "Delete attached files and clean up" }));
    expect(server.posted.map((body) => JSON.parse(body))).toEqual([{}, {}, { deleteFiles: true }]);
  });

  it("ends the signed-in view on a 401", async () => {
    const server = serve();
    open();
    await confirmCleanup();
    await server.reply(answer(401, { error: "unauthorized" }));
    expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Work/ })).toBeNull();
  });

  it("does not move a view that was left while the clean up ran", async () => {
    const server = serve();
    open();
    await confirmCleanup();
    fireEvent.click(screen.getByRole("link", { name: "All work & projects" }));
    await server.reply(
      answer(200, {
        history: {
          id: 1,
          session_id: FIRST,
          title: null,
          key: "o/r#7",
          repo: "o/r",
          mode: "draft",
          provider: "claude",
          started_at: "2026-12-01T00:00:00.000Z",
          ended_at: null,
          exit_code: null,
          duration_seconds: null,
          outcome_note: "cleaned up",
          transcript_available: false,
          created_at: "2026-12-01T00:05:01.000Z",
        },
      }),
    );
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "History" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Clean up" })).toBeNull();
  });
});

describe("work sessions list (/work)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const makeSession = (over: Record<string, unknown> = {}) => ({
    id: FIRST,
    key: "o/r#7",
    slug: "o__r__7",
    repo: "o/r",
    mode: "draft" as const,
    kind: "terminal" as const,
    provider: "claude",
    title: null,
    tmux_name: FIRST,
    status: "running" as const,
    started_at: "2026-12-01T00:00:00.000Z",
    agent_started_at: "2026-12-01T00:00:10.000Z",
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
  });

  it("lists active sessions and up to 5 recent ended sessions with a History link, and counts who waits beside the app", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-01T00:02:15.000Z") });
    const activeTerminal = makeSession({
      id: "holt-1111aaaa",
      key: "org/alpha#12",
      slug: "org__alpha__12",
      repo: "org/alpha",
      mode: "pair",
      provider: "claude",
      status: "waiting",
    });
    const activeChat = makeSession({
      id: "holt-2222bbbb",
      key: "org/beta#34",
      slug: "org__beta__34",
      repo: "org/beta",
      mode: "draft",
      kind: "chat",
      provider: "codex",
      status: "running",
      agent_started_at: "2026-12-01T00:01:15.000Z",
    });
    const endedList = Array.from({ length: 6 }, (_, index) =>
      makeSession({
        id: `holt-0000000${index}`,
        key: `org/ended#${index + 1}`,
        slug: `org__ended__${index + 1}`,
        repo: "org/ended",
        mode: "draft",
        provider: "claude",
        status: index === 0 ? "exited" : "ended",
        agent_started_at: "2026-12-01T00:00:00.000Z",
        ended_at: "2026-12-01T00:01:30.000Z",
        exit_code: index === 0 ? 0 : null,
        end_reason: index === 0 ? "exited" : "stopped",
      }),
    );

    render(
      <App
        initialEntries={["/work"]}
        loadStatus={never}
        loadScout={never}
        loadSessions={async () => ({
          sessions: [activeTerminal, activeChat, ...endedList],
          providers: [],
          max_sessions: 3,
        })}
      />,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));

    // They are Scout's, so the count of the one that waits stands beside Scout.
    const nav = screen.getByRole("navigation", { name: "Apps" });
    const scout = within(nav).getByRole("link", { name: "Scout" });
    expect(within(scout).getByLabelText("1 waiting for you").textContent).toBe("1");
    expect(within(nav).getByRole("link", { name: "Chat" }).querySelector("span")).toBeNull();

    // The one waiting for the owner stands first, the other below it.
    const waitingSection = screen.getByRole("region", { name: "Waiting for you" });
    const activeSection = screen.getByRole("region", { name: "Active sessions" });
    const alphaLink = within(waitingSection).getByRole("link", { name: "org/alpha#12" });
    expect(alphaLink.getAttribute("href")).toBe("/work/holt-1111aaaa");
    expect(waitingSection.textContent).toContain("pair");
    expect(waitingSection.textContent).toContain("Claude");
    expect(waitingSection.textContent).toContain("2m 05s");

    const betaLink = within(activeSection).getByRole("link", { name: "org/beta#34" });
    expect(betaLink.getAttribute("href")).toBe("/work/holt-2222bbbb/chat");
    expect(activeSection.textContent).toContain("Running");
    expect(activeSection.textContent).toContain("Codex");
    expect(activeSection.textContent).toContain("1m 00s");

    // Recent sessions caps at 5 and links to History.
    const endedSection = screen.getByRole("region", { name: "Recent sessions" });
    expect(
      within(endedSection).getByRole("link", { name: "org/ended#1" }).getAttribute("href"),
    ).toBe("/work/holt-00000000");
    expect(endedSection.textContent).toContain("Finished");
    expect(endedSection.textContent).toContain("Stopped");
    expect(endedSection.textContent).not.toMatch(/Exited|Ended ·|exit code/i);
    expect(within(endedSection).queryByRole("link", { name: "org/ended#6" })).toBeNull();
    expect(
      within(endedSection)
        .getByRole("link", { name: "View history and transcripts" })
        .getAttribute("href"),
    ).toBe("/history");
  });

  it("keeps the badge of a phone's Chat current on pages that do not list sessions", async () => {
    stubPhone();
    vi.useFakeTimers({ now: Date.parse("2026-12-01T00:02:15.000Z") });
    let status = "running";
    render(
      <App
        initialEntries={["/history"]}
        loadStatus={never}
        loadHistory={never}
        loadSessions={async () => ({
          sessions: [makeSession({ status, key: null, slug: null, repo: null })],
          providers: [],
          max_sessions: 3,
        })}
      />,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByLabelText("1 waiting")).toBeNull();
    status = "waiting";
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByLabelText("1 waiting")).toBeTruthy();
  });

  it("names sessions after the scout's headlines, in the list and in the search", async () => {
    const scout = {
      generated_at: "2026-12-03T00:00:00Z",
      to_do: 1,
      note: "",
      login: "owner",
      submit_url: "https://me.example.com",
      snooze_days: 3,
      enabled_actions: [],
      limits: { featured: 3, summary: 200 },
      inbox: [
        {
          id: "pairing",
          label: "Pairing",
          items: [{ key: "O/R#7", slug: "o__r__7", headline: "Fix the crash", repo: "o/r" }],
        },
      ],
      in_flight: [],
      portfolio: {
        merged_prs: 0,
        open_prs: 0,
        projects_with_merged_pr: 0,
        total_projects: 0,
      },
      log: { actions: [], runs: [] },
      sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" as const },
    };
    render(
      <App
        initialEntries={["/work"]}
        loadStatus={never}
        loadScout={async () => scout}
        loadSessions={async () => ({
          sessions: [
            makeSession({ kind: "chat", status: "waiting" }),
            makeSession({ id: "holt-4444dddd", key: null, slug: null, repo: null, title: "Notes" }),
            makeSession({ id: "holt-3333cccc", key: "x/y#2", slug: "x__y__2", status: "exited" }),
            makeSession({ id: "holt-2222bbbb", key: "x/y#1", slug: "x__y__1" }),
          ],
          providers: [],
          max_sessions: 3,
        })}
      />,
    );
    const list = screen.getByRole("main");
    const row = await within(list).findByRole("link", { name: "Fix the crash" });
    expect(row.getAttribute("href")).toBe(`/work/${FIRST}/chat`);
    expect(list.textContent).toContain("o/r#7 · Claude");
    // The sidebar of Chat has none of Scout's. The search has all, each with its app.
    const sidebar = screen.getByRole("complementary", { name: "Chat" });
    expect(
      within(sidebar)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Notes, running"]);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    fireEvent.change(screen.getByRole("searchbox", { name: /^Jump to/ }), {
      target: { value: "chats" },
    });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Fix the crashScout",
      "NotesChat",
      "x/y#1Scout",
      "x/y#2Scout",
    ]);
  });

  it("shows a clear empty state only when there are no sessions at all", async () => {
    render(
      <App
        initialEntries={["/work"]}
        loadStatus={never}
        loadScout={never}
        loadSessions={async () => ({ sessions: [], providers: [], max_sessions: 2 })}
      />,
    );
    expect(await screen.findByRole("heading", { name: "No sessions yet" })).toBeTruthy();
    expect(within(screen.getByRole("main")).getByRole("link", { name: "Picks" })).toBeTruthy();
    // No badge when nothing waits.
    expect(document.querySelector(".app-strip-badge")).toBeNull();
  });

  it("shows loading and error states when sessions cannot be loaded", async () => {
    const view = render(
      <App initialEntries={["/work"]} loadStatus={never} loadScout={never} loadSessions={never} />,
    );
    expect(screen.getByText("Loading sessions…")).toBeTruthy();
    view.unmount();

    let online = false;
    render(
      <App
        initialEntries={["/work"]}
        loadStatus={never}
        loadScout={never}
        loadSessions={async () => {
          if (!online) throw new Error("offline");
          return { sessions: [], providers: [], max_sessions: 2 };
        }}
      />,
    );
    expect(await screen.findByText("Unable to load sessions.")).toBeTruthy();
    online = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No sessions yet")).toBeTruthy();
  });

  it("navigates into a session when clicked from the /work list", async () => {
    const active = makeSession({ id: FIRST, key: "o/r#7", status: "running" });
    vi.stubGlobal("fetch", (url: string) => {
      if (url === `/api/sessions/${FIRST}`) {
        return Promise.resolve(answer(200, { session: active }));
      }
      return new Promise<Response>(() => undefined);
    });
    render(
      <App
        initialEntries={["/work"]}
        loadStatus={never}
        loadScout={never}
        loadSessions={async () => ({ sessions: [active], providers: [], max_sessions: 2 })}
      />,
    );
    fireEvent.click(await within(screen.getByRole("main")).findByRole("link", { name: "o/r#7" }));
    expect(await screen.findByRole("heading", { name: `Work · ${FIRST}` })).toBeTruthy();
  });
});
