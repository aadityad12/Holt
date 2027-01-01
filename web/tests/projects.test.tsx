// @vitest-environment jsdom
import type { ProjectDto, SessionDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  type InitialEntry,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewChatPage } from "../src/components/NewChatPage.js";
import { repoFromText } from "../src/components/ProjectChoice.js";
import { ProjectPage } from "../src/components/ProjectPage.js";
import { WorkSessionsList } from "../src/components/WorkSessionsList.js";
import { openRows } from "./rows.js";

const ALPHA = "project-0123abcd";
const EMPTY = "project-4567abcd";
const COPY = "copy-89abcdef";
const CREATED = "2026-12-01T00:00:00.000Z";

const project = (id: string, name: string, repo: string | null = null): ProjectDto => ({
  id,
  name,
  repo,
  dir: `/srv/agent/oss-contrib/${id}`,
  created_at: CREATED,
});
const PROJECTS = [project(ALPHA, "Alpha", "org/alpha"), project(EMPTY, "Notes")];

const chat = (id: string, more: Partial<SessionDto> = {}): SessionDto => ({
  id,
  key: null,
  slug: null,
  repo: null,
  title: `Chat ${id}`,
  mode: "draft",
  kind: "chat",
  provider: "claude-chat",
  tmux_name: id,
  status: "running",
  started_at: CREATED,
  agent_started_at: CREATED,
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
  ...more,
});
const inAlpha = { project: { id: ALPHA, name: "Alpha", repo: "org/alpha" } };

const CATALOG = {
  last_choice: { provider: "claude-chat" as const, model: "sonnet", effort: null },
  providers: [
    {
      provider: "claude-chat" as const,
      label: "Claude Code",
      source: "config" as const,
      default_model: "sonnet",
      default_effort: null,
      models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: [] }],
    },
  ],
};

type Answer = [status: number, body: unknown];

/** Answers by "METHOD path"; what is not listed is a 404. Returns the posts. */
function serve(answers: Record<string, Answer | (() => Answer)>) {
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      posted.push({ path: url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    }
    const found =
      answers[`${method} ${url}`] ??
      // No notes, unless a test has some.
      (url === "/api/context" ? [200, { notes: [] }] : [404, { error: "not found" }]);
    const [status, body] = typeof found === "function" ? found() : found;
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return posted;
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the project of a new chat", () => {
  beforeEach(() => window.localStorage.clear());

  async function open(
    path: InitialEntry = "/new",
    sessions: SessionDto[] = [],
    maxSessions?: number,
  ) {
    render(
      <MemoryRouter initialEntries={[path]}>
        <NewChatPage
          catalog={CATALOG}
          sessions={sessions}
          maxSessions={maxSessions}
          onPreference={() => undefined}
          onStarted={async () => undefined}
          onUnauthorized={() => undefined}
        />
      </MemoryRouter>,
    );
    await settle();
  }
  const select = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Project" });
  const send = async (message: string) => {
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: message },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle();
  };

  it("is none by default, and the last one chosen after that", async () => {
    const posted = serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open();
    expect(select().selectedOptions[0]!.textContent).toBe("No project");
    await send("Hello");
    expect(posted[0]!.body).not.toHaveProperty("project_id");
    fireEvent.change(select(), { target: { value: ALPHA } });
    cleanup();
    await open();
    expect(select().value).toBe(ALPHA);
    await send("Hello");
    expect(posted[1]!.body["project_id"]).toBe(ALPHA);
  });

  describe("draft", () => {
    const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    const type = (value: string) => fireEvent.change(box(), { target: { value } });

    const works = {
      "GET /api/projects": [200, { projects: PROJECTS }],
      "POST /api/sessions": [201, { session: chat("holt-00000001") }],
    } satisfies Record<string, Answer>;

    it("survives leaving the page, and is gone once it is sent", async () => {
      serve(works);
      await open();
      type("Half a thought");
      cleanup();
      await open();
      expect(box().value).toBe("Half a thought");
      await send("Half a thought, finished");
      cleanup();
      await open();
      expect(box().value).toBe("");
    });

    it("is kept when the chat could not be started", async () => {
      serve({
        "GET /api/projects": [200, { projects: PROJECTS }],
        "POST /api/sessions": [502, { error: "The chat runner is unavailable." }],
      });
      await open();
      await send("Do not lose this");
      expect(screen.getByRole("alert").textContent).toContain("unavailable");
      cleanup();
      await open();
      expect(box().value).toBe("Do not lose this");
    });

    it("is left alone by a message that comes from the Inbox", async () => {
      serve(works);
      await open();
      type("My draft");
      cleanup();
      await open({ pathname: "/new", state: { prefillMessage: "From the Inbox" } });
      expect(box().value).toBe("From the Inbox");
      type("From the Inbox, changed");
      await send("From the Inbox, sent");
      cleanup();
      await open();
      expect(box().value).toBe("My draft");
    });

    it("belongs to its project, and is not shown in another one", async () => {
      serve(works);
      await open(`/new?project=${ALPHA}`);
      type("About Alpha");
      cleanup();
      await open();
      expect(box().value).toBe("");
      type("About nothing");
      cleanup();
      await open(`/new?project=${ALPHA}`);
      expect(box().value).toBe("About Alpha");
      fireEvent.change(select(), { target: { value: EMPTY } });
      expect(box().value, "left where it was written on an earlier visit").toBe("");
      fireEvent.change(select(), { target: { value: ALPHA } });
      expect(box().value).toBe("About Alpha");
    });

    it("goes along when its project is chosen after it was written", async () => {
      serve(works);
      await open();
      type("Written first");
      fireEvent.change(select(), { target: { value: ALPHA } });
      expect(box().value).toBe("Written first");
      cleanup();
      await open(`/new?project=${ALPHA}`);
      expect(box().value).toBe("Written first");
      fireEvent.change(select(), { target: { value: "" } });
      expect(box().value).toBe("");
    });

    it("never replaces the draft another project has", async () => {
      serve(works);
      await open(`/new?project=${ALPHA}`);
      type("Kept in Alpha");
      cleanup();
      await open(`/new?project=${EMPTY}`);
      type("Just typed");
      fireEvent.change(select(), { target: { value: ALPHA } });
      expect(box().value).toBe("Kept in Alpha");
      fireEvent.change(select(), { target: { value: EMPTY } });
      expect(box().value).toBe("Just typed");
    });

    it("is not given to the last project by what comes from the Inbox", async () => {
      serve(works);
      await open();
      fireEvent.change(select(), { target: { value: ALPHA } });
      cleanup();
      await open({ pathname: "/new", state: { prefillMessage: "From the Inbox" } });
      expect(select().value).toBe("");
      fireEvent.change(select(), { target: { value: EMPTY } });
      expect(box().value, "it stays when a project is chosen").toBe("From the Inbox");
    });

    it("works on where nothing can be stored", async () => {
      serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
      vi.stubGlobal("localStorage", {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      });
      await open();
      type("Still here");
      expect(box().value).toBe("Still here");
    });
  });

  it("loads the projects again after a failure", async () => {
    serve({ "GET /api/projects": [500, { error: "x" }] });
    await open();
    serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(select()).getByRole("option", { name: "Alpha" })).toBeTruthy();
  });

  it("sends on Enter, and keeps Shift and Enter for a new line", async () => {
    const posted = serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open();
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.keyDown(box, { key: "Enter" });
    await settle();
    expect(posted, "an empty message is not sent").toEqual([]);
    fireEvent.change(box, { target: { value: "Hello" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    await settle();
    expect(posted).toEqual([]);
    fireEvent.keyDown(box, { key: "Enter" });
    await settle();
    expect(posted.map(({ body }) => body["message"])).toEqual(["Hello"]);
  });

  it("asks for a new request id when only the project changed", async () => {
    const posted = serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open();
    await send("Hello");
    await send("Hello");
    fireEvent.change(select(), { target: { value: EMPTY } });
    await send("Hello");
    const ids = posted.map(({ body }) => body["request_id"]);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("follows the address, and forgets a project that is gone", async () => {
    serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open(`/new?project=${EMPTY}`);
    expect(select().value).toBe(EMPTY);
    cleanup();
    await open("/new?project=project-ffffffff");
    expect(select().value).toBe("");
  });

  it("says when the chat gets its own copy, and when a folder is taken", async () => {
    serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open(`/new?project=${ALPHA}`, [chat("a", inAlpha)]);
    expect(screen.getByText(/will work in a separate copy/)).toBeTruthy();
    cleanup();
    await open(`/new?project=${ALPHA}`, [chat("a", { ...inAlpha, separate_copy: true })]);
    expect(screen.queryByText(/separate copy/)).toBeNull();
    cleanup();
    await open(`/new?project=${EMPTY}`, [
      chat("a", { project: { id: EMPTY, name: "Notes", repo: null } }),
    ]);
    expect(screen.getByText(/This folder has one chat at a time/)).toBeTruthy();
  });

  describe("when there is no place", () => {
    const inNotes = { project: { id: EMPTY, name: "Notes", repo: null } };
    const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
    const type = (value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value } });

    it("does not offer Send for a folder whose chat works, and does once that is stopped", async () => {
      const posted = serve({
        "GET /api/projects": [200, { projects: PROJECTS }],
        "POST /api/sessions/a/stop": [200, { session: chat("a", { status: "ended" }) }],
      });
      await open(`/new?project=${EMPTY}`, [chat("a", { ...inNotes, agent_state: "working" })]);
      type("Sort my notes");
      expect(button("Send").disabled).toBe(true);
      expect(screen.getByRole("link", { name: "Chat a" }).getAttribute("href")).toBe(
        "/work/a/chat",
      );
      fireEvent.click(button("Stop: Chat a"));
      await settle();
      expect(posted.map(({ path }) => path)).toEqual(["/api/sessions/a/stop"]);
      expect(button("Send").disabled).toBe(false);
      expect(screen.queryByRole("link", { name: "Chat a" })).toBeNull();
    });

    it("leaves Send to a folder whose chat can rest, but not when a command runs in it", async () => {
      serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
      const idle = chat("a", { ...inNotes, agent_state: "idle" });
      await open(`/new?project=${EMPTY}`, [idle]);
      type("Sort my notes");
      expect(button("Send").disabled).toBe(false);
      cleanup();
      const work = [
        {
          id: "1-1",
          command: "make",
          started_at: CREATED,
          line: null,
          progress: null,
          checked: true,
        },
      ];
      await open(`/new?project=${EMPTY}`, [{ ...idle, work }]);
      expect(button("Send").disabled).toBe(true);
    });

    it("says so when every place is taken, and not when one of the chats can rest", async () => {
      serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
      const busy = [chat("a", { agent_state: "working" }), chat("b", { agent_state: "waiting" })];
      await open("/new", busy, 2);
      type("Hello");
      expect(screen.getByText(/Every place is taken: 2 are active/)).toBeTruthy();
      expect(button("Send").disabled).toBe(true);
      cleanup();
      await open("/new", [busy[0]!, chat("b", { agent_state: "idle" })], 2);
      expect(button("Send").disabled).toBe(false);
      cleanup();
      await open("/new", busy, 3);
      expect(button("Send").disabled).toBe(false);
    });

    it("shows what the server says is in the way, idle first, and sends again once one is stopped", async () => {
      let full = true;
      const posted = serve({
        "GET /api/projects": [200, { projects: PROJECTS }],
        "POST /api/sessions": () =>
          full
            ? [
                409,
                {
                  error: "2 sessions are active already",
                  blockers: [
                    chat("a", { agent_state: "working" }),
                    chat("b", { agent_state: "idle" }),
                  ],
                },
              ]
            : [201, { session: chat("holt-00000001") }],
        "POST /api/sessions/b/stop": () => {
          full = false;
          return [200, { session: chat("b", { status: "ended" }) }];
        },
      });
      await open();
      await send("Do not lose this");
      expect(screen.getByRole("alert").textContent).toBe("2 sessions are active already");
      expect(
        screen
          .getAllByRole("link")
          .map(({ textContent, parentElement }) => [
            textContent,
            parentElement!.querySelector(".session-state")!.textContent,
          ]),
      ).toEqual([
        ["Chat b", "Ready"],
        ["Chat a", "Working"],
      ]);
      fireEvent.click(button("Stop and send: Chat b"));
      await settle();
      expect(posted.map(({ path }) => path)).toEqual([
        "/api/sessions",
        "/api/sessions/b/stop",
        "/api/sessions",
      ]);
      expect(posted[2]!.body["message"]).toBe("Do not lose this");
    });

    it("keeps what the owner made of a hand-over when they look at a chat in the way", async () => {
      serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
      const busy = chat("a", { agent_state: "working" });
      const page = (
        <NewChatPage
          catalog={CATALOG}
          sessions={[busy]}
          maxSessions={1}
          onPreference={() => undefined}
          onStarted={async () => undefined}
          onUnauthorized={() => undefined}
        />
      );
      function Other() {
        const navigate = useNavigate();
        return <button onClick={() => navigate(-1)}>Back</button>;
      }
      render(
        <MemoryRouter initialEntries={[{ pathname: "/new", state: { prefillMessage: "Saved" } }]}>
          <Routes>
            <Route path="/new" element={page} />
            <Route path="*" element={<Other />} />
          </Routes>
        </MemoryRouter>,
      );
      await settle();
      fireEvent.change(select(), { target: { value: ALPHA } });
      type("Saved, and my question");
      fireEvent.click(screen.getByRole("link", { name: "Chat a" }));
      fireEvent.click(button("Back"));
      await settle();
      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
        "Saved, and my question",
      );
      expect(select().value).toBe(ALPHA);
    });

    it("says when the chat in the way could not be stopped", async () => {
      serve({
        "GET /api/projects": [200, { projects: PROJECTS }],
        "POST /api/sessions/a/stop": [502, { error: "The runner does not answer." }],
      });
      await open(`/new?project=${EMPTY}`, [chat("a", { ...inNotes, agent_state: "working" })]);
      type("Sort my notes");
      fireEvent.click(button("Stop: Chat a"));
      await settle();
      expect(screen.getByRole("alert").textContent).toBe("The runner does not answer.");
      expect(button("Send").disabled).toBe(true);
    });

    it("drops the complaint when another project is chosen", async () => {
      serve({
        "GET /api/projects": [200, { projects: PROJECTS }],
        "POST /api/sessions": [409, { error: "No room", blockers: [chat("a")] }],
      });
      await open();
      await send("Hello");
      expect(screen.getByRole("alert")).toBeTruthy();
      fireEvent.change(select(), { target: { value: ALPHA } });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("link", { name: "Chat a" })).toBeNull();
    });
  });

  it("adds a project in the same place and chooses it", async () => {
    const added = project("project-aaaaaaaa", "org/beta", "org/beta");
    const posted = serve({
      "GET /api/projects": [200, { projects: PROJECTS }],
      "POST /api/projects": [201, { project: added }],
    });
    await open();
    fireEvent.change(select(), { target: { value: "new" } });
    const repo = screen.getByRole("textbox", { name: "Repository" });
    fireEvent.change(repo, { target: { value: "not a repository" } });
    fireEvent.keyDown(repo, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toContain("owner/name");
    expect(posted).toEqual([]);
    fireEvent.change(repo, { target: { value: "https://github.com/org/beta/issues/4" } });
    fireEvent.keyDown(repo, { key: "Enter" });
    await settle();
    expect(posted).toEqual([{ path: "/api/projects", body: { repo: "org/beta" } }]);
    expect(select().value).toBe(added.id);
    expect(screen.queryByRole("group", { name: "New project" })).toBeNull();
  });

  it("keeps what was typed for each kind apart, and drops an old complaint", async () => {
    serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    await open();
    fireEvent.change(select(), { target: { value: "new" } });
    const field = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });
    const kind = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));
    fireEvent.change(field("Repository"), { target: { value: "nonsense" } });
    fireEvent.keyDown(field("Repository"), { key: "Enter" });
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.change(field("Repository"), { target: { value: "org/beta" } });
    expect(screen.queryByRole("alert")).toBeNull();
    kind("Empty folder");
    expect(field("Name").value).toBe("");
    fireEvent.change(field("Name"), { target: { value: "Ideas" } });
    kind("GitHub repository");
    expect(field("Repository").value).toBe("org/beta");
    kind("Empty folder");
    expect(field("Name").value).toBe("Ideas");
  });

  it("opens with a new project when asked, keeping the draft, and only once", async () => {
    serve({ "GET /api/projects": [200, { projects: PROJECTS }] });
    window.localStorage.setItem("holt-last-project", ALPHA);
    let state: unknown;
    function State() {
      state = useLocation().state;
      return null;
    }
    render(
      <MemoryRouter initialEntries={["/work"]}>
        <Routes>
          <Route
            path="/work"
            element={
              <WorkSessionsList
                sessions={{ sessions: [], providers: [], max_sessions: 3 }}
                sessionsError={false}
                onRetry={() => undefined}
                titles={new Map()}
                projects={[]}
              />
            }
          />
          <Route
            path="/new"
            element={
              <>
                <State />
                <NewChatPage
                  catalog={CATALOG}
                  onPreference={() => undefined}
                  onStarted={async () => undefined}
                  onUnauthorized={() => undefined}
                />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByRole("link", { name: "New project" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Projects/ }));
    fireEvent.click(screen.getByRole("link", { name: "New project" }));
    await settle();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Repository" }));
    expect((state as { newProject?: unknown }).newProject).toBeUndefined();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), {
      target: { value: "Keep me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "New project" })).toBeNull();
    expect(select().value).toBe(ALPHA);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
      "Keep me",
    );
  });

  it("still starts a chat when the projects cannot be loaded, and says without which", async () => {
    window.localStorage.setItem("holt-last-project", ALPHA);
    const posted = serve({ "GET /api/projects": [500, { error: "no" }] });
    await open();
    expect(screen.getByRole("alert").textContent).toContain("will start without one");
    await send("Hello");
    expect(posted[0]!.body).not.toHaveProperty("project_id");
  });

  it.each([
    ["org/repo", "org/repo"],
    [" https://github.com/org/repo.git ", "org/repo"],
    ["github.com/org/repo/tree/main?x#y", "org/repo"],
    ["org", null],
    ["https://example.com/org/repo", null],
    ["../repo", null],
  ])("reads %j as %j", (text, repo) => expect(repoFromText(text)).toBe(repo));
});

describe("chats by project in Work", () => {
  it("puts those waiting first, then each project, and those without one last", () => {
    render(
      <MemoryRouter>
        <WorkSessionsList
          onRetry={() => undefined}
          sessions={{
            sessions: [
              chat("loose"),
              chat("a", { ...inAlpha, separate_copy: true }),
              chat("w", { ...inAlpha, status: "waiting" }),
              // Paused, and its process has ended: it waits, and does not run.
              chat("p", {
                ...inAlpha,
                status: "ended",
                paused: { reason: "time", at: CREATED },
              }),
            ],
            providers: [],
            max_sessions: 3,
          }}
          sessionsError={false}
          titles={new Map()}
          projects={PROJECTS}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)).toEqual([
      "Waiting for you",
      "Alpha",
      "No project",
      "Projects",
    ]);
    expect(screen.getByRole("region", { name: "Waiting for you" }).textContent).toContain(
      "Alpha · ",
    );
    const alpha = screen.getByRole("region", { name: "Alpha" });
    expect(alpha.textContent).toContain("separate copy");
    expect(within(alpha).getByRole("link", { name: "Alpha" }).getAttribute("href")).toBe(
      `/projects/${ALPHA}`,
    );
    expect(screen.getByRole("region", { name: "Projects" }).textContent).toContain("2 active");
  });

  it("can retry the project list independently of sessions", () => {
    const retry = vi.fn();
    render(
      <MemoryRouter>
        <WorkSessionsList
          sessions={{ sessions: [], providers: [], max_sessions: 3 }}
          sessionsError={false}
          onRetry={() => undefined}
          onRetryProjects={retry}
          titles={new Map()}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Projects" }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("filters to one kind of row, with its count", () => {
    render(
      <MemoryRouter>
        <WorkSessionsList
          onRetry={() => undefined}
          sessions={{
            sessions: [chat("a", inAlpha), chat("w", { status: "waiting" })],
            providers: [],
            max_sessions: 3,
          }}
          sessionsError={false}
          titles={new Map()}
          projects={PROJECTS}
        />
      </MemoryRouter>,
    );
    const headings = () =>
      screen.queryAllByRole("heading", { level: 2 }).map((node) => node.textContent);
    const show = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const total = 2 + PROJECTS.length;

    expect(screen.getByRole("button", { name: `All ${total}` }).ariaPressed).toBe("true");
    show("Active 2");
    expect(headings()).toEqual(["Waiting for you", "Alpha"]);
    show("Ended 0");
    expect(headings()).toEqual([]);
    expect(screen.getByText("No recent ended sessions.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View history and transcripts" })).toBeTruthy();
    show(`Projects ${PROJECTS.length}`);
    expect(headings()).toEqual(["Projects"]);
  });
});

describe("a project's page", () => {
  const copies = [
    {
      id: COPY,
      created_at: CREATED,
      state: "unsaved",
      branch: "holt/x",
      session_id: "e",
      in_use: false,
    },
  ];
  const removeUrl = `/api/projects/${ALPHA}/remove`;
  const deleteUrl = `/api/projects/${ALPHA}/copies/${COPY}/delete`;
  const refusal: Answer = [409, { error: "It holds uncommitted changes.", unsaved: true }];

  async function open(sessions: SessionDto[]) {
    render(
      <MemoryRouter>
        <ProjectPage
          projectId={ALPHA}
          sessions={{ sessions, providers: [], max_sessions: 3 }}
          titles={new Map()}
          onUnauthorized={() => undefined}
        />
      </MemoryRouter>,
    );
    await settle();
    openRows();
  }
  const ended = chat("e", { ...inAlpha, status: "ended", ended_at: CREATED });

  it("lists running chats first and leads to a new one", async () => {
    serve({
      "GET /api/projects": [200, { projects: PROJECTS }],
      [`GET /api/projects/${ALPHA}/copies`]: [200, { copies: [] }],
    });
    await open([ended, chat("r", inAlpha), chat("other")]);
    const rows = within(screen.getByRole("region", { name: "Chats" })).getAllByRole("heading", {
      level: 3,
    });
    expect(rows.map((row) => row.textContent)).toEqual(["Chat r", "Chat e"]);
    expect(screen.getByRole("link", { name: "New chat" }).getAttribute("href")).toBe(
      `/new?project=${ALPHA}`,
    );
    expect(screen.queryByRole("region", { name: "Separate copies" })).toBeNull();
    // A running chat keeps the project from being removed.
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("lists a paused chat once, whose process has ended", async () => {
    serve({
      "GET /api/projects": [200, { projects: PROJECTS }],
      [`GET /api/projects/${ALPHA}/copies`]: [200, { copies: [] }],
    });
    const paused = { reason: "quota" as const, at: CREATED };
    await open([ended, { ...ended, id: "p", title: "Chat p", end_reason: "paused", paused }]);
    const rows = within(screen.getByRole("region", { name: "Chats" })).getAllByRole("heading", {
      level: 3,
    });
    expect(rows.map((row) => row.textContent)).toEqual(["Chat p", "Chat e"]);
  });

  it("deletes a copy with unsaved work only after a second answer", async () => {
    let deletes = 0;
    const posted = serve({
      "GET /api/projects": [200, { projects: PROJECTS }],
      [`GET /api/projects/${ALPHA}/copies`]: () => [200, { copies: deletes < 2 ? copies : [] }],
      [`POST ${deleteUrl}`]: () => (++deletes === 1 ? refusal : [200, { ok: true }]),
    });
    await open([ended]);
    expect(screen.getByText("Has unsaved work")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete copy" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("It holds uncommitted changes.");
    expect(posted.map(({ body }) => body)).toEqual([{}]);
    fireEvent.click(screen.getByRole("button", { name: "Delete it and the unsaved work" }));
    await settle();
    expect(posted[1]).toEqual({ path: deleteUrl, body: { confirm_unsaved: true } });
    expect(screen.queryByRole("region", { name: "Separate copies" })).toBeNull();
  });

  it("keeps the files unless asked, and asks again about unsaved work", async () => {
    const posted = serve({
      "GET /api/projects": [200, { projects: PROJECTS }],
      [`GET /api/projects/${ALPHA}/copies`]: [200, { copies: [] }],
      [`POST ${removeUrl}`]: refusal,
    });
    await open([ended]);
    fireEvent.click(screen.getByRole("button", { name: "Remove from the list" }));
    await settle();
    expect(posted[0]).toEqual({ path: removeUrl, body: {} });
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Remove project and files" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Remove it and delete the unsaved work" }));
    await settle();
    expect(posted.slice(1).map(({ body }) => body)).toEqual([
      { delete_files: true },
      { delete_files: true, confirm_unsaved: true },
    ]);
  });
});
