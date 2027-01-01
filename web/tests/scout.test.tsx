// @vitest-environment jsdom
import type { InboxItem, ProjectDto, PullDto, SessionDto, SessionsResponse } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubPhone } from "./fixtures/phone.js";
import { App } from "../src/App.js";
import { pathsOfBriefing } from "../src/scout/Bench.js";
import { quoteOf } from "../src/github/quote.js";
import { findFiles, foldersOf } from "../src/scout/FileTree.js";
import { parseLayout, togglePane } from "../src/scout/layout.js";
import { chatOfPull, groupByRepo, parsePins, togglePin } from "../src/scout/repos.js";
import { ScoutChats } from "../src/scout/ScoutRail.js";
import { targetOf } from "../src/scout/start.js";
import { startOptions } from "../src/scout/StartBar.js";

vi.mock("../src/components/ChatView.js", () => ({
  ChatView: ({ insertDraft }: { insertDraft: { text: string } | null }) => (
    <div data-testid="chat-view">{insertDraft?.text}</div>
  ),
  isSendKey: () => false,
}));

const AT = "2026-12-20T08:00:00.000Z";
const session = (over: Partial<SessionDto> = {}): SessionDto => ({
  id: "holt-00000001",
  key: null,
  slug: null,
  repo: null,
  title: "A chat",
  project: { id: "project-00000001", name: "widget", repo: "acme/widget" },
  separate_copy: false,
  mode: "draft",
  kind: "chat",
  provider: "claude",
  model: null,
  status: "running",
  tmux_name: "holt-00000001",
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
const pull = (over: Partial<PullDto> = {}): PullDto => ({
  key: "acme/widget#9",
  repo: "acme/widget",
  number: 9,
  url: "https://github.com/acme/widget/pull/9",
  title: "Fix the loader",
  item_key: null,
  state: "open",
  finished_at: null,
  turn: "you",
  reason: "@ann asked for changes.",
  since: AT,
  checked_at: AT,
  problem: null,
  can_settle: true,
  chats: [],
  ...over,
});
const project = (over: Partial<ProjectDto> = {}): ProjectDto =>
  ({ id: "project-00000001", name: "widget", repo: "acme/widget", ...over }) as ProjectDto;
const pick = (over: Partial<InboxItem> = {}): InboxItem => ({
  key: "acme/widget#42",
  slug: "acme__widget__42",
  headline: "Loader crashes on an empty list",
  status: "suggested",
  mode: "draft",
  ...over,
});

describe("targetOf", () => {
  it.each([
    ["https://github.com/acme/widget", { repo: "acme/widget", issue: null }],
    ["github.com/acme/widget.git", { repo: "acme/widget", issue: null }],
    ["git@github.com:acme/widget.git", { repo: "acme/widget", issue: null }],
    [" acme/widget ", { repo: "acme/widget", issue: null }],
    ["acme/widget#42", { repo: "acme/widget", issue: "acme/widget#42" }],
    [
      "https://github.com/acme/widget/issues/42#issuecomment-1",
      { repo: "acme/widget", issue: "acme/widget#42" },
    ],
    ["https://github.com/acme/widget/tree/main/src", { repo: "acme/widget", issue: null }],
    ["https://evil.example/acme/widget", null],
    ["fix the loader", null],
    ["", null],
  ])("reads %j", (text, target) => {
    expect(targetOf(text)).toEqual(target);
  });
});

describe("startOptions", () => {
  const ids = (text: string, projects = [project()]) =>
    startOptions(text, [pick()], projects).map(({ id }) => id);

  it("offers picks and repositories that match what is typed", () => {
    expect(ids("")).toEqual(["pick:acme/widget#42", "repo:project-00000001"]);
    expect(ids("crash empty")).toEqual(["pick:acme/widget#42"]);
    expect(ids("nothing like it")).toEqual([]);
  });

  it("finds the pick of an issue's link, and offers other issues in their repository", () => {
    expect(ids("https://github.com/Acme/widget/issues/42")[0]).toBe("pick:acme/widget#42");
    expect(ids("https://github.com/acme/widget/issues/7")).toEqual([
      "issue:acme/widget#7",
      "repo:project-00000001",
    ]);
  });

  it("offers to clone a repository that is not here", () => {
    expect(ids("new/repo")).toEqual(["clone:new/repo"]);
    expect(ids("new/repo", [])).toEqual(["clone:new/repo"]);
  });
});

describe("the chats by repository", () => {
  const group = (over: Partial<Parameters<typeof groupByRepo>[0]> = {}) =>
    groupByRepo({
      sessions: [],
      projects: [],
      pulls: [],
      pinned: [],
      titles: new Map(),
      ...over,
    });

  it("leaves out chats without a repository and in an own one, which belong to Chat", () => {
    const groups = group({
      sessions: [
        session(),
        session({ id: "holt-00000002", project: null }),
        session({
          id: "holt-00000003",
          project: { id: "project-00000009", name: "Notes", repo: null },
        }),
        session({
          id: "holt-00000004",
          mode: "own",
          project: { id: "project-00000008", name: "site", repo: "me/site" },
        }),
      ],
      // Its project does not leave an empty place either.
      projects: [project({ id: "project-00000008", repo: "me/site", chat_mode: "own" })],
    });
    expect(groups.map(({ repo, chats }) => [repo, chats.length])).toEqual([["acme/widget", 1]]);
  });

  it("keeps a pick in an own repository, with the way to a new chat there", () => {
    const groups = group({
      sessions: [
        session({ mode: "own", key: "me/site#3", repo: "me/site", project: null }),
        session({ id: "holt-00000002", mode: "own", repo: "me/site", project: null }),
      ],
      projects: [project({ id: "project-00000008", repo: "me/site", chat_mode: "own" })],
    });
    expect(groups.map(({ repo, projectId, chats }) => [repo, projectId, chats.length])).toEqual([
      ["me/site", "project-00000008", 1],
    ]);
  });

  it("has pinned repositories on top, also without a chat", () => {
    const groups = group({
      sessions: [session()],
      projects: [project(), project({ id: "project-00000002", repo: "zed/last" })],
      pinned: ["Zed/Last"],
    });
    expect(groups.map(({ repo, pinned, projectId }) => [repo, pinned, projectId])).toEqual([
      ["Zed/Last", true, "project-00000002"],
      ["acme/widget", false, "project-00000001"],
    ]);
  });

  it("has chats that wait for the owner first, and marks a reply", () => {
    const [found] = group({
      sessions: [
        session({ id: "holt-0000000a", status: "ended", started_at: "2026-12-22T00:00:00.000Z" }),
        session({ id: "holt-0000000b" }),
        // It is shown in the chat that started it.
        session({ id: "holt-0000000d", parent_id: "holt-0000000b" }),
        session({ id: "holt-0000000c", status: "waiting", key: "acme/widget#42", title: null }),
      ],
      pulls: [pull({ chats: ["holt-0000000a"] })],
      titles: new Map([["acme/widget#42", "Loader crashes"]]),
    });
    expect(found!.chats.map(({ id, state, replied }) => [id, state, replied])).toEqual([
      ["holt-0000000c", "waiting", false],
      ["holt-0000000b", "working", false],
      ["holt-0000000a", "ended", true],
    ]);
    expect(found!.chats[0]).toMatchObject({ number: 42, title: "Loader crashes" });
  });

  it("has one tag in a row: what waits in the chat, then the pull request, then the rest", () => {
    const tagOf = (over: Partial<SessionDto>, turn: PullDto["turn"] = "you") => {
      const { container, unmount } = render(
        <MemoryRouter>
          <ScoutChats
            sessions={[session(over)]}
            projects={[]}
            pulls={{ available: true, pulls: [pull({ turn, chats: [session().id] })] }}
            titles={new Map()}
          />
        </MemoryRouter>,
      );
      const tags = [...container.querySelectorAll(".shell-tag")];
      const found = tags.map(({ textContent }) => textContent);
      unmount();
      return found;
    };
    expect(tagOf({ agent_state: "waiting" })).toEqual(["Needs approval"]);
    expect(tagOf({ paused: { reason: "quota", at: AT } })).toEqual(["Paused"]);
    expect(tagOf({ agent_state: "working" })).toEqual(["Your turn"]);
    expect(tagOf({ agent_state: "idle" })).toEqual(["Your turn"]);
    expect(tagOf({ status: "ended" })).toEqual(["Your turn"]);
    expect(tagOf({ agent_state: "working" }, "maintainer")).toEqual(["Working"]);
    expect(tagOf({ status: "ended" }, "maintainer")).toEqual([]);
  });

  it("finds the chat of a pull request by its link, or by the pick both came from", () => {
    const linked = session({ id: "holt-0000000a", status: "ended" });
    const begun = session({ id: "holt-0000000b", key: "Acme/Widget#42" });
    expect(chatOfPull(pull({ chats: [linked.id] }), [linked, begun])).toBe(linked);
    expect(chatOfPull(pull({ item_key: "acme/widget#42" }), [linked, begun])).toBe(begun);
    expect(chatOfPull(pull(), [linked, begun])).toBeUndefined();
  });

  it("pins and unpins, and ignores what else is stored", () => {
    expect(togglePin([], "a/b")).toEqual(["a/b"]);
    expect(togglePin(["A/B", "c/d"], "a/b")).toEqual(["c/d"]);
    expect(parsePins(["a/b", 3, "x"])).toEqual(["a/b"]);
    expect(parsePins({})).toEqual([]);
  });
});

describe("the workbench's helpers", () => {
  it("never hides the last pane, and forgets a layout that makes no sense", () => {
    const only = { chat: false, code: true, issue: false };
    expect(togglePane(only, "code")).toBe(only);
    expect(togglePane(only, "chat").chat).toBe(true);
    const usual = parseLayout(null);
    expect(
      parseLayout({ chatShare: 9, panes: { chat: false, code: false, issue: false } }),
    ).toEqual(usual);
  });

  it("finds files by any part of their path, those with it in their name first", () => {
    const paths = ["src/loader/index.ts", "src/loader.ts", "README.md"];
    expect(findFiles(paths, "loader")).toEqual(["src/loader.ts", "src/loader/index.ts"]);
    expect(findFiles(paths, "load index")).toEqual(["src/loader/index.ts"]);
    expect(foldersOf("a/b/c.ts")).toEqual(["a", "a/b"]);
  });

  it("reads the paths of a briefing in either shape", () => {
    const of = (code_locations: unknown) => pathsOfBriefing(pick({ briefing: { code_locations } }));
    expect(of(["src/a.ts:31", "src/b/c.ts"])).toEqual(["src/a.ts", "src/b/c.ts"]);
    expect(of([{ path: "src/a.ts", why: "here" }])).toEqual(["src/a.ts"]);
    expect(pathsOfBriefing(null)).toEqual([]);
  });

  it("says in the message whose words are quoted", () => {
    const message = {
      id: "1",
      kind: "line" as const,
      by: "ann",
      who: "person" as const,
      avatar: null,
      role: null,
      reactions: [],
      at: AT,
      body: "Why?\nIt is slow.",
      cut: false,
      url: "https://github.com/acme/widget/pull/9",
      verdict: null,
      code: {
        path: "src/a.ts",
        line: 4,
        side: "new" as const,
        hunk: "",
        thread: "1",
        state: "open" as const,
      },
    };
    expect(quoteOf(message, "acme/widget#9")).toBe(
      "@ann wrote in acme/widget#9 on `src/a.ts`, line 4:\n> Why?\n> It is slow.\n",
    );
  });
});

describe("Scout on a wide screen", () => {
  const chat = session({
    id: "holt-0000000a",
    title: "Fix the loader",
    key: null,
  });
  const general = session({ id: "holt-0000000b", title: "Shopping list", project: null });
  const own = session({
    id: "holt-0000000c",
    title: "Redo my site",
    mode: "own",
    status: "waiting",
    project: { id: "project-00000008", name: "site", repo: "me/site" },
  });
  let loadSessions: () => Promise<SessionsResponse>;
  let posts: { url: string; body: unknown }[];
  let refuse = false;

  beforeEach(() => {
    // The editor measures its text, which jsdom does not lay out.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    posts = [];
    refuse = false;
    window.localStorage.clear();
    loadSessions = async () => ({
      max_sessions: 3,
      providers: [
        {
          name: "claude",
          supports_read_only: true,
          problems: [],
          chat: true,
          modes: ["draft", "pair", "own"],
        },
      ],
      sessions: [chat, general, own],
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("min-width"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const message = {
      id: "m1",
      kind: "comment",
      by: "ann",
      who: "person",
      avatar: null,
      role: null,
      reactions: [],
      at: AT,
      body: "Please add a test.",
      cut: false,
      url: "https://github.com/acme/widget/pull/9#issuecomment-1",
      verdict: null,
      code: null,
    };
    const answers: Record<string, unknown> = {
      "/api/projects": {
        projects: [
          {
            id: "project-00000001",
            name: "widget",
            repo: "acme/widget",
            dir: "/srv/work/widget",
            created_at: AT,
            chat_mode: "draft",
            default_permission: "edit",
          },
        ],
      },
      "/api/scout/pulls": { available: true, pulls: [pull({ chats: [chat.id] })] },
      "/api/scout/pulls/acme/widget/9": {
        pull: pull({ chats: [chat.id] }),
        about: null,
        messages: [message],
        messages_cut: false,
        open: [message.id],
        files: [],
        files_cut: false,
        chat: null,
      },
      "/api/scout/issues/acme/widget/42": {
        key: "acme/widget#42",
        url: "https://github.com/acme/widget/issues/42",
        title: "Crash on an empty list",
        state: "open",
        closed_as: null,
        updated_at: AT,
        labels: [{ name: "bug", color: "d73a4a" }],
        assignees: [],
        messages: [{ ...message, body: "It crashes." }],
        messages_cut: false,
        read_at: AT,
      },
      "/api/chat/models": { providers: [], last_choice: null },
      "/api/pending": { pending: [] },
      "/api/scout/availability": { items: [] },
      [`/api/sessions/${chat.id}`]: { session: chat, owner_shell_enabled: false },
      [`/api/sessions/${own.id}`]: { session: own, owner_shell_enabled: false },
      [`/api/sessions/${own.id}/files`]: { state: "ok", paths: ["index.html"], cut: false },
      [`/api/sessions/${chat.id}/files`]: {
        state: "ok",
        paths: ["README.md", "src/loader.ts"],
        cut: false,
      },
      [`/api/sessions/${chat.id}/file?path=README.md`]: {
        state: "ok",
        version: "a".repeat(64),
        text: "# Widget\n",
        read_only: "Only to look at.",
      },
    };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as { start_anyway?: boolean };
        posts.push({ url, body });
        if (url === "/api/sessions" && refuse && body.start_anyway !== true) {
          return new Response(
            JSON.stringify({
              error: "Somebody is on it.",
              availability: {
                key: "acme/widget#42",
                state: "taken",
                reason: "Somebody is on it.",
                url: null,
                checked_at: AT,
              },
            }),
            { status: 409 },
          );
        }
        if (url === "/api/sessions") {
          return new Response(JSON.stringify({ session: chat }), { status: 201 });
        }
      }
      const found = url.includes("/changes?") ? { scope: "everything", files: [] } : answers[url];
      return found === undefined
        ? new Response("{}", { status: 404 })
        : new Response(JSON.stringify(found));
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const open = (path: string) =>
    render(
      <App
        initialEntries={[path]}
        loadStatus={() => new Promise<never>(() => undefined)}
        loadScout={async () => ({
          generated_at: AT,
          to_do: 0,
          note: "",
          login: "owner",
          inbox: [{ id: "ready", label: "Ready", items: [pick()] }],
          in_flight: [],
          limits: { featured: 3, summary: 200 },
          portfolio: {
            merged_prs: 0,
            open_prs: 0,
            projects_with_merged_pr: 0,
            total_projects: 0,
          },
          log: { actions: [], runs: [] },
          sync: { last_ok_at: AT, last_error: null, commit: "abc", schema: "ok" as const },
        })}
        loadSessions={() => loadSessions()}
      />,
    );
  const rail = () => screen.getByRole("complementary", { name: "Scout" });
  const shell = () => document.querySelector<HTMLElement>(".app-shell")!;
  const currentApps = () =>
    [...document.querySelectorAll(".app-strip [aria-current]")].map(({ ariaLabel }) => ariaLabel);

  it("has a sidebar with Scout's pages and chats only, beside the apps", async () => {
    open("/picks");
    expect(await within(rail()).findByRole("link", { name: /Fix the loader/ })).toBeTruthy();
    expect(screen.queryByText("Shopping list")).toBeNull();
    expect(screen.queryByText("Redo my site")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Chat" })).toBeNull();
    expect(currentApps()).toEqual(["Scout"]);
    expect(shell().dataset["sidebar"]).toBe("open");
    const link = (name: string | RegExp) =>
      within(rail()).getByRole("link", { name }).getAttribute("href");
    expect(link("Picks")).toBe("/picks");
    expect(link(/^Pull requests/)).toBe("/picks/sent");
    expect((await within(rail()).findByTitle("Waiting for you")).textContent).toBe(
      "1 waiting for you",
    );
    expect(link("New chat")).toBe("/picks/new");

    fireEvent.click(within(rail()).getByRole("button", { name: "Pin acme/widget" }));
    expect(window.localStorage.getItem("holt:scout:pins")).toBe('["acme/widget"]');
    fireEvent.click(within(rail()).getByRole("button", { name: "Hide Scout sidebar" }));
    expect(within(rail()).queryByRole("link", { name: /Fix the loader/ })).toBeNull();
    expect(shell().dataset["sidebar"]).toBe("collapsed");
    fireEvent.click(within(rail()).getByRole("button", { name: "Show Scout sidebar" }));
    expect(within(rail()).getByRole("link", { name: /Fix the loader/ })).toBeTruthy();
  });

  it("keeps Scout's chats out of the sidebar of Chat, and counts who waits by app", async () => {
    open("/new");
    const sidebar = screen.getByRole("complementary", { name: "Chat" });
    expect(await within(sidebar).findByRole("link", { name: /Redo my site/ })).toBeTruthy();
    expect(within(sidebar).getByRole("link", { name: /Shopping list/ })).toBeTruthy();
    expect(within(sidebar).queryByRole("link", { name: /Fix the loader/ })).toBeNull();
    const badge = (app: string) =>
      within(screen.getByRole("link", { name: app })).queryByLabelText("1 waiting for you");
    expect(badge("Chat")).toBeTruthy();
    await waitFor(() => expect(badge("Scout")).toBeTruthy());
  });

  it("has the code beside a chat in an own repository, which stays in Chat", async () => {
    open(`/work/${own.id}/chat`);
    fireEvent.click(await screen.findByRole("button", { name: "Show the files" }));
    expect(await screen.findByRole("button", { name: "index.html" })).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "Chat" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Scout" })).toBeNull();
    expect(currentApps()).toEqual(["Chat"]);
  });

  it.each([
    ["Scout", chat],
    ["Chat", general],
  ])("says whose chat it is only once that is known, here %s's", async (app, { id }) => {
    let answer = (): void => undefined;
    const loaded = loadSessions();
    loadSessions = () => new Promise((done) => (answer = () => done(loaded)));
    open(`/work/${id}/chat`);
    expect(currentApps()).toEqual([]);
    expect(screen.queryByRole("complementary", { name: "Scout" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Chat" })).toBeNull();
    // The room for a sidebar is there, so that nothing moves.
    expect(shell().dataset["sidebar"]).toBe("open");
    await act(async () => answer());
    expect(currentApps()).toEqual([app]);
    expect(screen.getByRole("complementary", { name: app })).toBeTruthy();
    expect(shell().dataset["sidebar"]).toBe("open");
  });

  it("starts a pick from the bar on top, and asks first when somebody is on it", async () => {
    refuse = true;
    open("/picks");
    await screen.findByRole("button", { name: "Loader crashes on an empty list" });
    const field = screen.getByRole("combobox", { name: "New chat" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "loader" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Start anyway" }));
    await screen.findByTestId("chat-view");
    expect(posts.filter(({ url }) => url === "/api/sessions").map(({ body }) => body)).toEqual([
      { key: "acme/widget#42", provider: "claude", kind: "chat" },
      { key: "acme/widget#42", provider: "claude", kind: "chat", start_anyway: true },
    ]);
  });

  it("leads from a reply to its chat, with what was said beside the code", async () => {
    open("/picks");
    const replies = screen.getByRole("region", { name: "Replies" });
    fireEvent.click(await within(replies).findByRole("link", { name: "Fix the loader" }));
    expect(await screen.findByText("Please add a test.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ask about this" }));
    expect(screen.getByTestId("chat-view").textContent).toBe(
      "@ann wrote in acme/widget#9:\n> Please add a test.\n",
    );
  });

  it("opens files, and hides each pane but the last", async () => {
    open(`/work/${chat.id}/chat`);
    // The list of files stays out of the way until it is asked for.
    fireEvent.click(await screen.findByRole("button", { name: "Show the files" }));
    expect(screen.getByRole("button", { name: "Files" }).ariaExpanded).toBe("true");
    fireEvent.click(await screen.findByRole("button", { name: "README.md" }));
    const code = screen.getByRole("region", { name: "Code" });
    expect(await within(code).findByText(/Read only/)).toBeTruthy();
    const toggle = (name: string) =>
      within(screen.getByRole("group", { name: "Shown panes" })).getByRole("button", { name });
    fireEvent.click(toggle("Chat"));
    fireEvent.click(toggle("Issue"));
    fireEvent.click(toggle("Code"));
    expect(["Chat", "Code", "Issue"].map((name) => toggle(name).ariaPressed)).toEqual([
      "false",
      "true",
      "false",
    ]);
    // It goes on in the background, so its conversation is not lost.
    expect(screen.getByTestId("chat-view")).toBeTruthy();
  });

  it("shows an issue that is named for the chat, and remembers it", async () => {
    open(`/work/${chat.id}/chat`);
    fireEvent.click(await screen.findByRole("button", { name: "Issue", pressed: false }));
    const field = await screen.findByLabelText("Which issue is this about?");
    const show = () => fireEvent.click(screen.getByRole("button", { name: "Show it here" }));
    fireEvent.change(field, { target: { value: "the crash" } });
    show();
    expect(screen.getByRole("alert").textContent).toMatch(/number of an issue/);
    fireEvent.change(field, { target: { value: "42" } });
    show();
    expect(await screen.findByRole("heading", { name: "Crash on an empty list" })).toBeTruthy();
    expect(window.localStorage.getItem(`holt:scout:issue:${chat.id}`)).toBe('"acme/widget#42"');
  });

  it("leaves a chat without a repository to Chat, with no code beside it", async () => {
    open(`/work/${general.id}/chat`);
    expect(await screen.findByRole("complementary", { name: "Chat" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Scout" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show the files" })).toBeNull();
  });

  it("starts a new chat only in a repository", async () => {
    open("/picks/new");
    const choice = await screen.findByRole("combobox", { name: "Repository" });
    await waitFor(() => expect(within(choice).getByRole("option", { name: "acme/widget" })));
    expect(within(choice).queryByRole("option", { name: "No project" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Look around" },
    });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    await act(async () => undefined);
  });

  describe("on a phone", () => {
    beforeEach(() => void stubPhone());
    const view = (name: RegExp) =>
      within(screen.getByRole("group", { name: "View" })).getByRole("button", { name });

    it("has its pages in tabs, above the bar of all apps", async () => {
      open("/picks");
      expect(await screen.findByRole("button", { name: /^Loader crashes/ })).toBeTruthy();
      expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
      const tabs = () => screen.getByRole("navigation", { name: "Scout" });
      const go = (name: RegExp) => fireEvent.click(within(tabs()).getByRole("link", { name }));

      expect(await within(tabs()).findByLabelText("1 waiting for you")).toBeTruthy();
      go(/^Replies/);
      expect(screen.getByRole("heading", { level: 1, name: "Replies" })).toBeTruthy();
      expect(await screen.findByRole("link", { name: "Fix the loader" })).toBeTruthy();
      go(/^Chats/);
      expect(screen.getByRole("heading", { level: 1, name: "Chats" })).toBeTruthy();
      expect(screen.queryByRole("link", { name: /Redo my site/ })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Pin acme/widget" }));
      expect(window.localStorage.getItem("holt:scout:pins")).toBe('["acme/widget"]');
      go(/^New/);
      expect(await screen.findByRole("combobox", { name: "Repository" })).toBeTruthy();
      expect(within(tabs()).getByRole("link", { name: "New" }).ariaCurrent).toBe("page");
    });

    it("lists only the chats of Chat in the bar, and gives a chat the whole screen", async () => {
      open("/inbox");
      fireEvent.click(await screen.findByRole("button", { name: /^Chat/ }));
      const sheet = screen.getByRole("dialog", { name: "Chats" });
      expect(await within(sheet).findByRole("link", { name: /Shopping list/ })).toBeTruthy();
      expect(within(sheet).queryByRole("link", { name: /Fix the loader/ })).toBeNull();
      fireEvent.click(within(sheet).getByRole("link", { name: /Redo my site/ }));
      await waitFor(() => view(/^Code/));
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
      expect(document.querySelector(".mobile-topbar")).toBeNull();
      expect(screen.getByRole("link", { name: "Back to work" }).getAttribute("href")).toBe("/work");
      // Those would be Scout's.
      expect(screen.queryByRole("link", { name: "Other chats" })).toBeNull();
    });

    it("shows the reply first when one comes from it, and takes it into the chat", async () => {
      open("/picks/replies");
      fireEvent.click(await screen.findByRole("link", { name: "Fix the loader" }));
      expect(await screen.findByText("Please add a test.")).toBeTruthy();
      expect(view(/^Issue/).ariaPressed).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Ask about this" }));
      expect(view(/^Chat/).ariaPressed).toBe("true");
      expect(screen.getByTestId("chat-view").textContent).toContain("> Please add a test.");
    });

    it("shows the files or one of them, and keeps it while one looks elsewhere", async () => {
      open(`/work/${chat.id}/chat`);
      await waitFor(() => view(/^Code/));
      expect(screen.queryByRole("region", { name: "Code" })).toBeNull();
      fireEvent.click(view(/^Code/));
      fireEvent.click(await screen.findByRole("button", { name: "README.md" }));
      expect(await screen.findByText(/Read only/)).toBeTruthy();
      const files = () => screen.getByRole("button", { name: "Files" });
      expect(files().ariaExpanded).toBe("false");
      fireEvent.click(files());
      expect(files().ariaExpanded).toBe("true");
      fireEvent.click(files());

      fireEvent.click(view(/^Chat/));
      fireEvent.click(view(/^Code/));
      expect(screen.getByText(/Read only/)).toBeTruthy();
      expect(files().ariaExpanded).toBe("false");
    });
  });
});
