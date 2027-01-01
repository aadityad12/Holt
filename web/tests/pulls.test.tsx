// @vitest-environment jsdom
/** The pull requests Scout follows: the lists, the page of one, and the chat begun from it. */
import type { PullAbout, PullDetailResponse, PullDto, PullMessage, SessionDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, type AppProps } from "../src/App.js";
import type { InsertedDraft } from "../src/components/ChatView.js";
import { stubPhone } from "./fixtures/phone.js";

vi.mock("../src/components/ChatView.js", () => ({
  ChatView: ({ insertDraft }: { insertDraft: InsertedDraft | null }) => (
    <div data-testid="chat-view">
      {JSON.stringify({ ...insertDraft, id: undefined, file: insertDraft?.file?.name })}
    </div>
  ),
  isSendKey: () => false,
}));

const CHAT = "holt-0123abcd";
const EVIL = '<img src=x onerror="alert(1)">';

const pull = (over: Partial<PullDto> = {}): PullDto => ({
  key: "octo/widgets#12",
  repo: "octo/widgets",
  number: 12,
  url: "https://github.com/octo/widgets/pull/12",
  title: "Fix the widget",
  item_key: null,
  state: "open",
  finished_at: null,
  turn: "you",
  reason: "@ann asked for changes.",
  since: "2026-12-20T10:00:00.000Z",
  checked_at: "2026-12-23T10:00:00.000Z",
  problem: null,
  can_settle: true,
  chats: [],
  ...over,
});
const other = (number: number, over: Partial<PullDto> = {}): PullDto =>
  pull({
    key: `octo/gears#${number}`,
    repo: "octo/gears",
    number,
    title: `Gear ${number}`,
    ...over,
  });

const message = (over: Partial<PullMessage> = {}): PullMessage => ({
  id: "comment-1",
  kind: "comment",
  by: "ann",
  who: "person",
  avatar: null,
  role: null,
  reactions: [],
  at: "2026-12-20T10:00:00.000Z",
  body: "Please add a test.",
  cut: false,
  url: "https://github.com/octo/widgets/pull/12#issuecomment-1",
  verdict: null,
  code: null,
  ...over,
});
const onLine = (id: string, line: number | null, over: object = {}, body = `About ${id}`) =>
  message({
    id,
    kind: "line",
    body,
    code: {
      path: "widget.js",
      line,
      side: "new",
      hunk: "@@ -1 +1,2 @@\n old hunk",
      thread: id,
      state: "open",
      ...over,
    },
  });

const detail = (over: Partial<PullDetailResponse> = {}): PullDetailResponse => ({
  pull: pull(),
  about: null,
  messages: [message()],
  messages_cut: false,
  files: [
    {
      path: "widget.js",
      old_path: null,
      added: 1,
      removed: 1,
      patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c",
    },
    { path: "logo.png", old_path: null, added: 0, removed: 0, patch: null },
  ],
  files_cut: false,
  open: [],
  followed: true,
  commit: "a".repeat(40),
  chat: {
    material: "MATERIAL",
    fix: { title: "Fix #12: Fix the widget", message: "Fix it." },
    reply: { title: "Reply #12: Fix the widget", message: "Draft it." },
    reply_note: "You send it.",
    checks: [],
  },
  ...over,
});

const about = (checks: PullAbout["checks"]): PullAbout => ({
  description: message({ id: "description", by: "me", who: "you", body: "" }),
  updated_at: "2026-12-20T10:00:00.000Z",
  draft: false,
  base: "main",
  head: "me:fix/widget",
  labels: [],
  reviewers: [],
  checks,
  commits: 1,
  changed_files: 1,
  added: 1,
  removed: 1,
});

const PROJECT = {
  id: "project-0a1b2c3d",
  name: "widgets",
  repo: "octo/widgets",
  dir: "/srv/agent/oss-contrib/octo__widgets",
  created_at: "2026-12-01T00:00:00.000Z",
};

const MODELS = {
  last_choice: null,
  providers: [
    {
      provider: "claude-chat",
      label: "Claude Code",
      source: "config",
      default_model: "sonnet",
      default_effort: null,
      models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: [] }],
    },
  ],
};

interface Server {
  pulls: PullDto[] | null;
  available: boolean;
  detail: PullDetailResponse;
  projects: object[];
  posts: { url: string; body: unknown }[];
  refuse?: { status: number; error: string };
}

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function serve(over: Partial<Server> = {}): Server {
  const server: Server = {
    pulls: [pull()],
    available: true,
    detail: detail(),
    projects: [],
    posts: [],
    ...over,
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : init.body;
      server.posts.push({ url, body });
      if (server.refuse !== undefined && url.startsWith("/api/scout/pulls")) {
        return answer(server.refuse.status, { error: server.refuse.error });
      }
      if (url === "/api/scout/pulls/unfollow") return answer(200, { ok: true });
      return url.startsWith("/api/scout/pulls")
        ? answer(200, { pull: pull() })
        : answer(500, { error: "Not in this test." });
    }
    if (url === "/api/scout/pulls") {
      return server.pulls === null
        ? answer(500, {})
        : answer(200, { available: server.available, pulls: server.pulls });
    }
    if (url === "/api/scout/pulls/octo/widgets/12") return answer(200, server.detail);
    if (url === "/api/scout/pulls/octo/widgets/12/review") {
      return answer(200, {
        title: "Review #12: Fix the widget",
        message: "Review it.",
        review: { key: "octo/widgets#12", head: "a".repeat(40), base: "main" },
        material: "MATERIAL",
      });
    }
    if (url === "/api/projects") return answer(200, { projects: server.projects });
    return new Promise<Response>(() => undefined);
  });
  return server;
}

const never = () => new Promise<never>(() => undefined);
const open = (path: string, loadSessions: AppProps["loadSessions"] = never) =>
  render(
    <App
      initialEntries={[path]}
      loadStatus={never}
      loadScout={never}
      loadSessions={loadSessions}
    />,
  );
const page = async () => {
  const view = open("/picks/pull/octo/widgets/12");
  await screen.findByRole("heading", { level: 1 });
  return view;
};
const tab = (name: RegExp) =>
  fireEvent.click(
    within(screen.getByRole("group", { name: "Pull request" })).getByRole("button", { name }),
  );
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Sent and Merged", () => {
  it("groups what is sent by whose turn it is, the owner's first", async () => {
    serve({
      pulls: [
        other(1, { turn: "maintainer", since: null }),
        other(2, { turn: "unknown", reason: "GitHub could not be reached." }),
        other(3, { reason: "A check failed: lint." }),
        pull({ reason: "@bo wrote to you." }),
        other(4, { state: "merged", turn: null, finished_at: "2026-12-22T10:00:00.000Z" }),
      ],
    });
    open("/picks/sent");
    expect(await screen.findByText("@bo wrote to you.")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Your turn",
      "Not known",
      "Waiting for the maintainer",
    ]);
    expect(screen.queryByText("Gear 4")).toBeNull();
    expect(screen.getByRole("link", { name: "Open 2 for you" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Fix the widget" }).getAttribute("href")).toBe(
      "/picks/pull/octo/widgets/12",
    );
    fireEvent.click(screen.getByRole("link", { name: "Merged" }));
    expect(await screen.findByText("Gear 4")).toBeTruthy();
    expect(screen.queryByText("Fix the widget")).toBeNull();
  });

  it("adds one by its link, and shows why GitHub or Holt refuses it", async () => {
    const server = serve({ refuse: { status: 409, error: "Holt follows only your own." } });
    open("/picks/sent");
    const input = await screen.findByLabelText("Follow another pull request of yours");
    const link = "https://github.com/octo/gears/pull/3";
    fireEvent.change(input, { target: { value: ` ${link} ` } });
    fireEvent.click(button("Add"));
    expect((await screen.findByRole("alert")).textContent).toBe("Holt follows only your own.");
    expect(server.posts).toEqual([{ url: "/api/scout/pulls", body: { link } }]);
    delete server.refuse;
    server.pulls = [other(3)];
    fireEvent.click(button("Add"));
    expect(await screen.findByText("Gear 3")).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("says so without Scout, and when the list cannot be loaded", async () => {
    serve({ available: false, pulls: [] });
    open("/picks/sent");
    expect(await screen.findByText(/once Scout is connected/)).toBeTruthy();
    cleanup();
    serve({ pulls: null });
    open("/picks/sent");
    expect(await screen.findByText("Unable to load your pull requests.")).toBeTruthy();
  });
});

describe("the count of pull requests that wait", () => {
  const badge = () => document.querySelector(".app-strip-badge")?.textContent;

  it("stands beside Scout on every page, and not under a new chat", async () => {
    serve({
      pulls: [
        ...[1, 2].map((number) => other(number)),
        other(7, { reason: "A check failed: lint.", can_settle: false }),
        other(8, { turn: "maintainer" }),
      ],
    });
    open("/new");
    await waitFor(() => expect(badge()).toBe("3"));
    expect(screen.queryByText("Gear 1")).toBeNull();
    cleanup();
    open("/history");
    await waitFor(() => expect(badge()).toBe("3"));
  });

  it("does not show an old turn when the list cannot be loaded again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = serve();
    open("/new");
    await waitFor(() => expect(badge()).toBe("1"));
    server.pulls = null;
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(badge()).toBeUndefined();
  });
});

describe("the page of a pull request", () => {
  it("shows whose turn it is, the conversation, and comments below their lines", async () => {
    serve({
      detail: detail({
        messages: [
          message({ body: `Hello **there** ${EVIL}` }),
          message({ id: "c2", by: "ci[bot]", who: "bot", body: "Coverage fell." }),
          message({ id: "r1", kind: "review", verdict: "changes", body: "" }),
          onLine("on-new", 2),
          onLine("reply", 2, { thread: "on-new" }),
          onLine("on-old", 2, { side: "old" }),
          onLine("outdated", null),
          onLine("elsewhere", 4, { path: "gone.js" }),
        ],
        about: about([{ name: `lint ${EVIL}`, state: "failed", url: null }]),
      }),
    });
    const { container } = await page();
    await screen.findByText("there");
    // As on GitHub an image, from this host and without what else was written in it.
    const [image, ...more] = container.querySelectorAll("img");
    expect(more).toEqual([]);
    expect(image!.getAttribute("src")).toMatch(/^\/api\/scout\/images\?url=https%3A%2F%2Fgithub/);
    expect(image!.hasAttribute("onerror")).toBe(false);
    expect(screen.getByText("Your turn")).toBeTruthy();
    expect(screen.getByText("there").tagName).toBe("STRONG");
    expect(screen.getByText(/requested changes/)).toBeTruthy();
    expect(screen.getByText("Coverage fell.").closest("[data-who='bot']")).toBeTruthy();

    tab(/^Checks/);
    expect(screen.getByText(`lint ${EVIL}`)).toBeTruthy();
    tab(/^Files changed/);
    const diff = screen.getByRole("region", { name: "Diff" });
    // Below the line they are about: the removed one, then the added one with its reply.
    const rows = [...diff.children].map((row) =>
      row.matches(".changes-line")
        ? row.querySelector("code")!.textContent
        : [...row.querySelectorAll(".gh-comment-body")].map((body) => body.textContent!.trim()),
    );
    expect(rows).toEqual([
      "@@ -1,2 +1,2 @@",
      "a",
      "b",
      ["About on-old"],
      "c",
      ["About on-new", "About reply"],
    ]);
    const file = diff.closest("li")!;
    expect(within(file).getByText("About outdated").closest(".pull-loose")).toBeTruthy();
    expect(within(file).getByText("4 comments")).toBeTruthy();
    const gone = screen.getByText("About elsewhere").closest(".pull-gone") as HTMLElement;
    expect(within(gone).getByText("gone.js:4")).toBeTruthy();
    expect(within(gone).getByText("old hunk")).toBeTruthy();
  });

  it("adds the project first when there is none, and says when that fails", async () => {
    const server = serve();
    await page();
    fireEvent.click(await screen.findByRole("button", { name: "Work on it" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not in this test.");
    expect(server.posts).toEqual([{ url: "/api/projects", body: { repo: "octo/widgets" } }]);
    expect(screen.queryByRole("heading", { name: "New chat" })).toBeNull();
  });

  it("offers no reply where the project wants none by AI, and says why", async () => {
    const chat = { ...detail().chat!, reply: null, reply_note: "It accepts no posts by AI." };
    serve({ detail: detail({ chat }) });
    await page();
    expect(await screen.findByText("It accepts no posts by AI.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /reply/ })).toBeNull();
  });

  it("settles with the time of what is shown, and only what can be settled", async () => {
    const server = serve();
    await page();
    fireEvent.click(await screen.findByRole("button", { name: "Needs no answer" }));
    await waitFor(() =>
      expect(server.posts).toEqual([
        {
          url: "/api/scout/pulls/settle",
          body: { key: "octo/widgets#12", seen_at: "2026-12-23T10:00:00.000Z" },
        },
      ]),
    );
    cleanup();
    serve({ detail: detail({ pull: pull({ can_settle: false }) }) });
    await page();
    expect(screen.queryByRole("button", { name: "Needs no answer" })).toBeNull();
  });

  it("offers no work on one that is merged", async () => {
    serve({
      detail: detail({
        pull: pull({ state: "merged", turn: null, can_settle: false }),
        chat: null,
      }),
    });
    await page();
    expect(screen.queryByRole("button", { name: /Work on it|reply/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(button("Stop following")).toBeTruthy();
  });

  it("can only be read and reviewed when it is not followed", async () => {
    serve({
      pulls: [],
      projects: [PROJECT],
      detail: detail({
        followed: false,
        chat: null,
        pull: pull({ turn: null, reason: "", can_settle: false }),
      }),
    });
    await page();
    const review = await screen.findByRole("button", { name: "Review it" });
    for (const name of [/follow/, /^Check now/, /Work on it/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(document.querySelector(".pull-turn")).toBeNull();
    fireEvent.click(review);
    expect(await screen.findByRole("heading", { name: "New chat" })).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
      "Review it.",
    );
    expect(
      await screen.findByRole("button", { name: "Choose permission: Read only" }),
    ).toBeTruthy();
    expect(screen.getByText(/works in a copy of the project/)).toBeTruthy();
    expect(screen.queryByText(/is not known to be your own repository/)).toBeNull();
  });

  it("says why GitHub could not be read", async () => {
    serve({
      detail: detail({
        pull: pull({
          turn: "unknown",
          reason: "GitHub could not be reached.",
          problem: "GitHub could not be reached.",
          checked_at: null,
          can_settle: false,
        }),
        messages: [],
        files: null,
        chat: null,
      }),
    });
    await page();
    await waitFor(() => expect(screen.getByText("Not known")).toBeTruthy());
    expect(screen.getAllByText("GitHub could not be reached.")).toHaveLength(1);
    expect(screen.getByText("Not checked yet")).toBeTruthy();
  });
});

describe("a chat begun for a pull request", () => {
  it("starts in the project with the message, and with what people wrote as a file", async () => {
    const server = serve({ projects: [PROJECT] });
    const base = globalThis.fetch;
    let file: File | undefined;
    const answers: Record<string, () => Response> = {
      "/api/chat/models": () => answer(200, MODELS),
      "/api/chat/attachments": () =>
        answer(200, {
          attachment: {
            id: "att_0123456789abcdef01234567",
            name: "pull-request-12.txt",
            size_bytes: 8,
            media_type: "text/plain",
            kind: "text",
          },
        }),
      "/api/sessions": () => answer(200, { session }),
    };
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === "/api/chat/attachments") file = init?.body as File;
      const known = answers[url];
      if (known === undefined) return base(url, init);
      if (init?.method === "POST" && url === "/api/sessions") {
        server.posts.push({ url, body: JSON.parse(String(init.body)) as unknown });
      }
      return Promise.resolve(known());
    });
    await page();
    fireEvent.click(await screen.findByRole("button", { name: "Draft a reply" }));
    expect(await screen.findByRole("heading", { name: "New chat" })).toBeTruthy();
    // Nothing starts by itself: the owner reads the message and sends it.
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
      "Draft it.",
    );
    expect(await screen.findByText("pull-request-12.txt")).toBeTruthy();
    expect(await file!.text()).toBe("MATERIAL");
    expect(server.posts).toEqual([]);
    await waitFor(() => expect(button("Send")).toHaveProperty("disabled", false));
    fireEvent.click(button("Send"));
    await waitFor(() => expect(server.posts).toHaveLength(2));
    expect(server.posts).toMatchObject([
      {
        url: "/api/sessions",
        body: {
          message: "Draft it.",
          title: "Reply #12: Fix the widget",
          permission: "read",
          project_id: PROJECT.id,
          attachment_ids: ["att_0123456789abcdef01234567"],
        },
      },
      { url: "/api/scout/pulls/chats", body: { key: "octo/widgets#12", session_id: CHAT } },
    ]);
  });

  it.each([
    ["Full access", "in somebody else's project", { chat_mode: "draft" }],
    ["Full access", "that wants to see each step", { chat_mode: "pair" }],
    ["Can edit", "that takes no code by AI", { chat_mode: "own" }],
    ["Can edit", "whose rules are not known", { chat_mode: null }],
  ])("starts at %s for one %s", async (level, _where, rules) => {
    serve({ projects: [{ ...PROJECT, ...rules, default_permission: "read" }] });
    await page();
    fireEvent.click(await screen.findByRole("button", { name: "Work on it" }));
    expect(await screen.findByRole("button", { name: `Choose permission: ${level}` })).toBeTruthy();
    expect(screen.queryByText(/is not known to be your own repository/)).toBeNull();
  });

  it("starts as any other chat once the owner picks another project", async () => {
    const elsewhere = { ...PROJECT, id: "project-1a1b2c3d", name: "gears", repo: "octo/gears" };
    serve({
      projects: [PROJECT, elsewhere].map((project) => ({
        ...project,
        chat_mode: "draft",
        default_permission: "read",
      })),
    });
    await page();
    fireEvent.click(await screen.findByRole("button", { name: "Work on it" }));
    await screen.findByRole("button", { name: "Choose permission: Full access" });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: elsewhere.id } });
    expect(button("Choose permission: Read only")).toBeTruthy();
  });

  const session = {
    id: CHAT,
    key: null,
    slug: null,
    repo: null,
    project: { id: PROJECT.id, name: "widgets", repo: "octo/widgets" },
    mode: "draft",
    kind: "chat",
    provider: "claude",
    model: "opus",
    effort: "high",
    title: null,
    tmux_name: CHAT,
    status: "running",
    started_at: "2026-12-01T00:00:00.000Z",
    agent_started_at: null,
    ended_at: null,
    exit_code: null,
    end_reason: null,
    started_by: "owner:phone",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 1,
  };
  const chatPage = async (pulls: PullDto[]) => {
    serve({ pulls });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === `/api/sessions/${CHAT}`
        ? Promise.resolve(answer(200, { session, owner_shell_enabled: false }))
        : base(url, init),
    );
    open(`/work/${CHAT}/chat`, async () => ({ sessions: [], providers: [], max_sessions: 2 }));
    await screen.findByRole("link", { name: "widgets" });
  };

  /** The page of the pull request, whose chat was begun for it. */
  const withChat = async (over: object, checks: PullDetailResponse["chat"] = detail().chat) => {
    const known = { ...session, title: "Widget work", ...over };
    const linked = pull({ chats: [CHAT] });
    const server = serve({
      pulls: [linked],
      projects: [PROJECT],
      detail: detail({
        pull: linked,
        chat: checks,
        about: about([{ name: "lint", state: "failed", url: null }]),
      }),
    });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
      url === `/api/sessions/${CHAT}`
        ? Promise.resolve(answer(200, { session: known, owner_shell_enabled: false }))
        : base(url, init),
    );
    open("/picks/pull/octo/widgets/12", async () => ({
      sessions: [known as unknown as SessionDto],
      providers: [],
      max_sessions: 2,
    }));
    await screen.findByRole("button", { name: "Work on it" });
    return server;
  };
  const inserted = () => JSON.parse(screen.getByTestId("chat-view").textContent!) as object;

  it.each([
    ["runs", { status: "running" }],
    ["ended and can go on", { status: "ended", can_continue: true }],
  ])("goes on in the chat it has when that %s", async (_name, over) => {
    await withChat(over);
    expect(await screen.findByRole("link", { name: "Widget work" })).toBeTruthy();
    fireEvent.click(button("Draft a reply"));
    await waitFor(() =>
      expect(inserted()).toEqual({
        text: "Draft it.",
        file: "pull-request-12.txt",
        level: "read",
      }),
    );
  });

  it("opens a new chat when the owner wants one, or the old one cannot go on", async () => {
    await withChat({ status: "running" });
    fireEvent.click(await screen.findByRole("button", { name: "Use a new chat" }));
    expect(screen.getByText(/Opens a new chat/)).toBeTruthy();
    fireEvent.click(button("Work on it"));
    expect(await screen.findByRole("heading", { name: "New chat" })).toBeTruthy();
    cleanup();
    for (const over of [
      { status: "ended", can_continue: false },
      { status: "running", parent_id: "holt-00000001" },
    ]) {
      await withChat(over);
      await screen.findByText(/Chats about it/);
      expect(screen.queryByRole("button", { name: "Use a new chat" })).toBeNull();
      fireEvent.click(button("Work on it"));
      expect(await screen.findByRole("heading", { name: "New chat" })).toBeTruthy();
      cleanup();
    }
  });

  it("hands over a failed check, and a comment to ask about, from its page too", async () => {
    const check = { name: "lint", title: "Fix #12: lint", message: "Fix check 1." };
    await withChat({ status: "running" }, { ...detail().chat!, checks: [check] });
    await screen.findByRole("link", { name: "Widget work" });
    tab(/^Checks/);
    fireEvent.click(button("Fix this check"));
    await waitFor(() =>
      expect(inserted()).toEqual({
        text: "Fix check 1.",
        file: "pull-request-12.txt",
        level: "full",
      }),
    );
    cleanup();
    await withChat({ status: "running" });
    await screen.findByRole("link", { name: "Widget work" });
    fireEvent.click(screen.getAllByRole("button", { name: "Ask about this" }).at(-1)!);
    await waitFor(() =>
      expect(inserted()).toEqual({
        text: "@ann wrote in octo/widgets#12:\n> Please add a test.\n",
      }),
    );
  });

  it("leads back to it, and can publish while it is open", async () => {
    await chatPage([pull({ chats: [CHAT] })]);
    expect(
      (await screen.findByRole("link", { name: "Pull request #12" })).getAttribute("href"),
    ).toBe("/picks/pull/octo/widgets/12");
    expect(button("Publish…")).toBeTruthy();
  });

  it("has Publish in its menu on a phone, without a briefing", async () => {
    stubPhone();
    await chatPage([pull({ chats: [CHAT] })]);
    await screen.findByRole("link", { name: "Pull request #12" });
    fireEvent.click(button("Session menu"));
    expect(screen.queryByRole("menuitem", { name: "Briefing" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Publish…" }));
    expect(screen.getByRole("dialog", { name: "Publish" })).toBeTruthy();
  });

  it("cannot publish once it is merged, and can publish in a GitHub project without a PR", async () => {
    await chatPage([pull({ chats: [CHAT], state: "merged", turn: null })]);
    await screen.findByRole("link", { name: "Pull request #12" });
    expect(screen.queryByRole("button", { name: "Publish…" })).toBeNull();
    cleanup();
    await chatPage([pull()]);
    await act(async () => undefined);
    expect(screen.getByRole("button", { name: "Publish…" })).toBeTruthy();
  });
});
