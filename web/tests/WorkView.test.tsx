// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { formatSessionEndDetail } from "../src/components/session-status.js";
import { formatRuntime } from "../src/components/WorkView.js";
import type { ConnectionStatus } from "../src/terminal/connection.js";

/** The terminals on screen, by the socket they look at. */
const terminals = vi.hoisted(
  () =>
    new Map<
      string,
      {
        onStatus?: (status: ConnectionStatus) => void;
        onOutput?: () => void;
        ended?: boolean;
        endedDetail?: string | null;
        mounts: number;
      }
    >(),
);

vi.mock("../src/terminal/TerminalView.js", async () => {
  const { useEffect } = await import("react");
  return {
    TerminalView: (props: {
      sessionId?: string;
      wsPath?: string;
      onStatus?: (status: ConnectionStatus) => void;
      onOutput?: () => void;
      ended?: boolean;
      endedDetail?: string | null;
    }) => {
      const path = props.wsPath ?? `/ws/terminal/${props.sessionId}`;
      const entry = terminals.get(path) ?? { mounts: 0 };
      if (props.onStatus !== undefined) entry.onStatus = props.onStatus;
      if (props.onOutput !== undefined) entry.onOutput = props.onOutput;
      if (props.ended !== undefined) entry.ended = props.ended;
      if (props.endedDetail !== undefined) entry.endedDetail = props.endedDetail;
      terminals.set(path, entry);
      useEffect(() => {
        entry.mounts += 1;
      }, [entry]);
      return (
        <div
          data-testid="terminal"
          data-path={path}
          data-ended={props.ended ? "yes" : "no"}
          data-ended-detail={props.endedDetail ?? ""}
        />
      );
    },
  };
});

vi.mock("../src/components/ChatView.js", () => ({
  ChatView: () => <div data-testid="chat-view" />,
}));

const ID = "holt-0123abcd";
const AGENT = `/ws/terminal/${ID}`;
const SHELL = `/ws/owner-shell?sessionId=${ID}`;
const SCRIPT = "<script>alert(1)</script>";

type Session = Record<string, unknown>;

const session = (over: Session = {}): Session => ({
  id: ID,
  key: "o/r#7",
  slug: "o__r__7",
  repo: "o/r",
  mode: "draft",
  provider: "claude",
  title: null,
  tmux_name: ID,
  status: "running",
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

const PAIR_FACTS = {
  fix_plan: ["Guard the empty list", "Add a test"],
  code_locations: ["src/list.ts:40"],
  explain_questions: ["Why is the list empty here?"],
  pr_facts: ["Fixes a crash on empty input"],
  comment_facts: ["- reproduced on main"],
};

const item = (briefing: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  key: "o/r#7",
  slug: "o__r__7",
  field: { id: "devtools", label: "Developer tools", why: "You use this kind of tool." },
  project_intro: "Lists things for **developers**.",
  plan_steps: ["Read the loader", "Fix the guard"],
  briefing: {
    summary: "It crashes on an empty list.",
    why: "Small and in your language.",
    difficulty: "easy",
    time_estimate: "45-90 min",
    walkthrough: "## How it loads\n\nThe loader reads `list.ts`.",
    tests: { ran: true, command: "pnpm test -- list", result: "ok" },
    ai_disclosure: "Say that AI helped.",
    claim_comment: "I'd like to take this.",
    ...briefing,
  },
  ...extra,
});

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const SHELL_OK = {
  unix_user: "aadi",
  max_session_age_hours: 12,
  clone_path: "/srv/agent/oss-contrib/o__r",
  clones: [{ repo: "o/r", path: "/srv/agent/oss-contrib/o__r" }],
};

interface Server {
  session: Session;
  item: () => Response;
  shell: () => Response;
  publish: () => Response;
  post: (url: string) => Response;
  posts: { url: string; body: unknown }[];
  gets: string[];
}

function serve(over: Partial<Server> = {}): Server {
  const server: Server = {
    session: session(),
    item: () =>
      answer(200, {
        item: item(),
        sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
      }),
    shell: () => answer(200, SHELL_OK),
    publish: () => answer(500, { error: "unexpected" }),
    post: () => answer(500, { error: "unexpected" }),
    posts: [],
    gets: [],
    ...over,
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      server.posts.push({ url, body: JSON.parse(String(init.body)) as unknown });
      return Promise.resolve(server.post(url));
    }
    server.gets.push(url);
    if (url === `/api/sessions/${ID}`) {
      return Promise.resolve(answer(200, { session: server.session }));
    }
    if (url === "/api/scout/item/o__r__7") return Promise.resolve(server.item());
    if (url.startsWith("/api/owner-shell")) return Promise.resolve(server.shell());
    if (url.startsWith("/api/publish/preview")) return Promise.resolve(server.publish());
    return new Promise<Response>(() => undefined);
  });
  return server;
}

const briefingOf =
  (briefing: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  (): Response =>
    answer(200, {
      item: item(briefing, extra),
      sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
    });

const never = () => new Promise<never>(() => undefined);

function open() {
  return render(<App initialEntries={[`/work/${ID}`]} loadStatus={never} loadScout={never} />);
}

const panel = () => screen.getByRole("complementary", { name: "Briefing" });
const loaded = () => screen.findByRole("heading", { name: "Summary" });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const paths = () => screen.queryAllByTestId("terminal").map((el) => el.getAttribute("data-path"));

const RULE = "You write every post and the PR text. The agent never runs on its own.";

beforeEach(() => {
  terminals.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("work view: the briefing", () => {
  const COMMON = [
    "Lists things for",
    "Developer tools",
    "You use this kind of tool.",
    "It crashes on an empty list.",
    "Small and in your language.",
    "easy",
    "45-90 min",
    "Read the loader",
    "Fix the guard",
    "How it loads",
    "pnpm test -- list",
    "Say that AI helped.",
  ];
  const FACTS = Object.values(PAIR_FACTS)
    .flat()
    .map((fact) => fact.replace(/^- /, ""));

  it("shows a draft briefing's fields, without the facts for writing posts", async () => {
    serve({ item: briefingOf(PAIR_FACTS) });
    open();
    await loaded();
    const text = panel().textContent;
    for (const expected of COMMON) expect(text).toContain(expected);
    for (const fact of FACTS) expect(text).not.toContain(fact);
    expect(within(panel()).getByText("draft")).toBeTruthy();
    // Markdown is rendered, by SafeMarkdown.
    expect(panel().querySelector(".safe-markdown strong")?.textContent).toBe("developers");
    expect(screen.queryByText(RULE)).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it.each(["pair", "own"] as const)("shows a %s briefing's facts and the rule", async (mode) => {
    serve({ session: session({ mode }), item: briefingOf({ ...PAIR_FACTS, mode }) });
    open();
    await loaded();
    const text = panel().textContent;
    for (const expected of [...COMMON, ...FACTS]) expect(text).toContain(expected);
    expect(within(panel()).getByText(mode)).toBeTruthy();
    for (const title of [
      "Fix plan",
      "Code locations",
      "Questions to be able to answer",
      "Facts for your PR",
      "Facts for your comment",
    ]) {
      expect(within(panel()).getByRole("heading", { name: title })).toBeTruthy();
    }
    expect(screen.getByText(RULE)).toBeTruthy();
  });

  it("takes facts given as a string or an object", async () => {
    serve({
      session: session({ mode: "own" }),
      item: briefingOf({
        fix_plan: "One step only",
        code_locations: { loader: "src/list.ts" },
        explain_questions: [{ q: "Why?", a: "Because." }],
        pr_facts: 7,
        comment_facts: [],
      }),
    });
    open();
    await loaded();
    for (const expected of ["One step only", "loader: src/list.ts", "q: Why?; a: Because."]) {
      expect(panel().textContent).toContain(expected);
    }
    expect(within(panel()).queryByRole("heading", { name: "Facts for your comment" })).toBeNull();
  });

  it("says clearly when the project forbids AI-written posts", async () => {
    serve({ item: briefingOf({ ai_posts_forbidden: true }) });
    open();
    await loaded();
    expect(within(panel()).getByRole("note").textContent).toContain("forbids AI-written posts");
    // Outside the drawer, so a closed one on a phone still shows it.
    expect(panel().querySelector(".work-briefing-body [role=note]")).toBeNull();
  });

  it("renders <script> in any field as text, never as HTML", async () => {
    serve({
      session: session({ mode: "pair" }),
      item: briefingOf(
        {
          summary: SCRIPT,
          why: `inline ${SCRIPT} too`,
          difficulty: SCRIPT,
          time_estimate: SCRIPT,
          walkthrough: `${SCRIPT}\n\n> ${SCRIPT}\n\n- ${SCRIPT}`,
          tests: { command: SCRIPT },
          ai_disclosure: SCRIPT,
          fix_plan: [SCRIPT],
          code_locations: [SCRIPT],
          explain_questions: [SCRIPT],
          pr_facts: [SCRIPT],
          comment_facts: [SCRIPT],
        },
        {
          project_intro: SCRIPT,
          plan_steps: [SCRIPT],
          field: { id: "x", label: SCRIPT, why: SCRIPT },
        },
      ),
    });
    const { container } = open();
    await loaded();
    expect(container.ownerDocument.querySelectorAll("script")).toHaveLength(0);
    // Every one of the 18 is on screen as the characters written.
    expect(panel().textContent.split(SCRIPT)).toHaveLength(19);
  });

  it("is a drawer that starts closed, and opens above the terminal", async () => {
    serve();
    open();
    await loaded();
    const toggle = button("Show briefing");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel().getAttribute("data-open")).toBe("false");
    fireEvent.click(toggle);
    expect(button("Hide briefing").getAttribute("aria-expanded")).toBe("true");
    expect(panel().getAttribute("data-open")).toBe("true");
    // The panel comes before the terminals in the page.
    const terminal = screen.getByTestId("terminal");
    expect(panel().compareDocumentPosition(terminal) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("closes the drawer by CSS on a phone only", () => {
    const css = readFileSync("src/styles/app.css", "utf8");
    const phone = css.slice(css.lastIndexOf("@media (max-width: 640px)"));
    expect(phone).toMatch(/\.work-briefing-toggle \{\s*display: inline-block;/);
    expect(phone).toMatch(/\.work-briefing-body \{\s*display: none;/);
    expect(phone).toMatch(/\[data-open="true"\] \.work-briefing-body \{\s*display: block;/);
    expect(phone).toMatch(/\.work-terminals \.terminal-screen \{[^}]*100dvh/);
    expect(css).toMatch(/^\.work-briefing-toggle \{\s*display: none;/m);
  });

  it.each([
    [404, "The scout has no briefing for this item any more."],
    [500, "Unable to load the briefing."],
  ])("says so when the briefing answers %i", async (status, message) => {
    serve({ item: () => answer(status, { error: "x" }) });
    open();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByTestId("terminal")).toBeTruthy();
  });
});

describe("work view: the session", () => {
  it("shows the state, mode, provider and a running time that moves", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-01T00:01:15.000Z") });
    serve();
    open();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText("claude")).toBeTruthy();
    expect(screen.getByTestId("runtime").textContent).toBe("1m 05s");
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByTestId("runtime").textContent).toBe("1m 07s");
  });

  it("shows how long an ended session ran, and offers no stop", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-03T00:00:00.000Z") });
    serve({ session: session({ status: "ended", ended_at: "2026-12-01T01:02:10.000Z" }) });
    open();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByText("Ended")).toBeTruthy();
    expect(screen.getByTestId("runtime").textContent).toBe("1h 02m");
    expect(button("Stop session").disabled).toBe(true);
  });

  it("formats a running time", () => {
    expect([-5, 0, 59, 61, 3600, 7265].map(formatRuntime)).toEqual([
      "0s",
      "0s",
      "59s",
      "1m 01s",
      "1h 00m",
      "2h 01m",
    ]);
  });

  it("starts a waiting session by opening the agent tab, then reads its state again", async () => {
    const server = serve({
      session: session({ status: "pending_attach", agent_started_at: null }),
    });
    open();
    expect(await screen.findByText("Waiting to be opened")).toBeTruthy();
    expect(screen.getByTestId("runtime").textContent).toBe("not started");
    // The agent tab is the one shown, so its terminal attaches at once.
    expect(paths()).toEqual([AGENT]);
    server.session = session();
    act(() => terminals.get(AGENT)?.onStatus?.("connected"));
    expect(await screen.findByText("Running")).toBeTruthy();
  });

  it("shows the unattended notice and the own banner", async () => {
    serve({
      session: session({
        mode: "own",
        unattended_since: "2026-12-01T00:03:00.000Z",
        own_changed: true,
        own_banner: "files changed in an own project",
      }),
    });
    open();
    expect(await screen.findByText(/Nobody has watched this session since/)).toBeTruthy();
    expect(screen.getByText("files changed in an own project")).toBeTruthy();
  });

  it("stops the session", async () => {
    const server = serve({
      post: () =>
        answer(200, {
          session: session({ status: "ended", ended_at: "2026-12-01T00:01:00.000Z" }),
        }),
    });
    open();
    await screen.findByText("Running");
    fireEvent.click(button("Stop session"));
    expect(await screen.findByText("Ended")).toBeTruthy();
    expect(server.posts).toEqual([{ url: `/api/sessions/${ID}/stop`, body: {} }]);
  });

  it("says why a stop was refused", async () => {
    serve({ post: () => answer(409, { error: "the session is already being stopped" }) });
    open();
    await screen.findByText("Running");
    fireEvent.click(button("Stop session"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "the session is already being stopped",
    );
  });

  it("drops the item only once confirmed", async () => {
    const server = serve({
      post: () =>
        answer(200, {
          ok: true,
          pending: {
            id: 1,
            key: "o/r#7",
            action: "unpair",
            status: "dispatched",
            created_at: "2026-12-01T00:00:00.000Z",
            run_url: null,
            error: null,
            dry_run: false,
          },
        }),
    });
    open();
    await screen.findByText("Running");
    fireEvent.click(button("Drop it"));
    fireEvent.click(button("Keep it"));
    expect(screen.queryByRole("group", { name: "Confirm drop" })).toBeNull();
    fireEvent.click(button("Drop it"));
    expect(server.posts).toEqual([]);
    fireEvent.click(button("Confirm drop"));
    await waitFor(() =>
      expect(server.posts).toEqual([
        { url: "/api/actions", body: { key: "o/r#7", action: "unpair" } },
      ]),
    );
  });

  it("opens and closes the clean up card", async () => {
    serve();
    open();
    await screen.findByText("Running");
    expect(screen.queryByRole("heading", { name: "Clean up" })).toBeNull();
    fireEvent.click(button("Clean up…"));
    expect(screen.getByRole("heading", { name: "Clean up" })).toBeTruthy();
    fireEvent.click(button("Clean up…"));
    expect(screen.queryByRole("heading", { name: "Clean up" })).toBeNull();
  });
});

describe("work view: publish", () => {
  const PREVIEW = {
    session_id: ID,
    key: "o/r#7",
    repo: "o/r",
    mode: "draft",
    branch: "fix/list",
    base_branch: "main",
    head: "a".repeat(40),
    clone_path: "/srv/agent/oss-contrib/o__r",
    ready: true,
    blockers: [],
    commits: ["abc1234 Guard the empty list"],
    authors: ["Aadi <aadi@example.com>"],
    diff_stat: " list.ts | 2 +-",
    diff: "+<script>alert(1)</script>",
    diff_truncated: false,
    title: "Guard the empty list",
    body: "Fixes the crash.",
    base: "main",
    pr_facts: [],
    requires_attestation: false,
    disclosure: null,
    disclosure_note: null,
    commands: ["gh pr create --repo o/r"],
  };

  it("opens the sheet from a button that then says the clone is ready", async () => {
    const server = serve({ publish: () => answer(200, PREVIEW) });
    open();
    await screen.findByText("Running");
    expect(screen.queryByRole("heading", { name: "Publish" })).toBeNull();
    expect(server.gets.filter((url) => url.startsWith("/api/publish"))).toEqual([]);
    fireEvent.click(button("Publish…"));
    expect(await screen.findByRole("heading", { name: "Publish" })).toBeTruthy();
    await waitFor(() => expect(button("Publish… (ready)")).toBeTruthy());
    expect(server.gets).toContain(`/api/publish/preview?session=${ID}`);
    fireEvent.click(button("Close"));
    expect(screen.queryByRole("heading", { name: "Publish" })).toBeNull();
  });

  it("says the clone is blocked when it is", async () => {
    serve({
      publish: () =>
        answer(200, { ...PREVIEW, ready: false, blockers: ["The clone has uncommitted changes."] }),
    });
    open();
    await screen.findByText("Running");
    fireEvent.click(button("Publish…"));
    await waitFor(() => expect(button("Publish… (blocked)")).toBeTruthy());
    expect(screen.getByText("The clone has uncommitted changes.")).toBeTruthy();
  });

  it("ends the signed-in view on a 401", async () => {
    serve({ publish: () => answer(401, { error: "unauthorized" }) });
    open();
    await screen.findByText("Running");
    fireEvent.click(button("Publish…"));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Agent" })).toBeNull());
  });
});

describe("work view: the owner shell tab", () => {
  const openShell = async () => {
    fireEvent.click(await screen.findByRole("tab", { name: "Owner shell" }));
  };

  it("asks only once the tab is opened, then warns whose shell it is", async () => {
    const server = serve();
    open();
    await screen.findByText("Running");
    expect(server.gets.filter((url) => url.startsWith("/api/owner-shell"))).toEqual([]);
    await openShell();
    const banner = await screen.findByText(
      "This shell runs as aadi. Commands here can push to GitHub.",
    );
    expect(server.gets).toContain(`/api/owner-shell?sessionId=${ID}`);
    const note = banner.closest("[role=note]")?.textContent ?? "";
    expect(note).toContain("o/r: /srv/agent/oss-contrib/o__r");
    expect(note).toContain(
      "holtgit -C /srv/agent/oss-contrib/o__r push https://github.com/<you>/<repo> <branch>",
    );
    // The agent's terminal stays attached behind the shell.
    expect(paths()).toEqual([AGENT, SHELL]);
    fireEvent.click(screen.getByRole("tab", { name: "Agent" }));
    expect(paths()).toEqual([AGENT, SHELL]);
    expect(terminals.get(AGENT)?.mounts).toBe(1);
    expect(terminals.get(SHELL)?.mounts).toBe(1);
  });

  it.each([
    [404, { code: "disabled", error: "the owner shell is turned off" }, "turned off"],
    [
      403,
      { code: "stale_sign_in", error: "Pair with a fresh pairing code." },
      "fresh pairing code",
    ],
    [403, { code: "forbidden", error: "not from here" }, "not from here"],
  ])("opens no terminal on a %i (%o)", async (status, body, text) => {
    serve({ shell: () => answer(status, body) });
    open();
    await openShell();
    const tabpanel = screen.getByRole("tabpanel", { name: "Owner shell" });
    await waitFor(() => expect(tabpanel.textContent).toContain(text));
    expect(paths()).toEqual([AGENT]);
  });

  it("lists the trap audit's findings and opens no terminal", async () => {
    serve({
      shell: () =>
        answer(403, {
          code: "clone_findings",
          error: "The owner shell stays closed.",
          clones: [
            {
              repo: "o/r",
              path: "/srv/agent/oss-contrib/o__r",
              findings: [
                {
                  kind: "hook",
                  path: "/srv/agent/oss-contrib/o__r/.git/hooks/pre-push",
                  detail: "an executable hook",
                },
              ],
            },
          ],
        }),
    });
    open();
    await openShell();
    expect((await screen.findByRole("alert")).textContent).toBe("The owner shell stays closed.");
    const tabpanel = screen.getByRole("tabpanel", { name: "Owner shell" });
    expect(tabpanel.textContent).toContain("hook: an executable hook");
    expect(tabpanel.textContent).toContain(".git/hooks/pre-push");
    expect(paths()).toEqual([AGENT]);
  });

  it("asks again when the socket cannot connect, and closes on a refusal", async () => {
    const server = serve();
    open();
    await openShell();
    await screen.findByRole("note");
    // Still allowed: the terminal keeps retrying, as the same terminal.
    await act(async () => terminals.get(SHELL)?.onStatus?.("reconnecting"));
    expect(paths()).toEqual([AGENT, SHELL]);
    expect(terminals.get(SHELL)?.mounts).toBe(1);
    server.shell = () => answer(403, { code: "stale_sign_in", error: "too old" });
    await act(async () => terminals.get(SHELL)?.onStatus?.("reconnecting"));
    await waitFor(() => expect(paths()).toEqual([AGENT]));
    expect(screen.getByRole("alert").textContent).toBe("too old");
    server.shell = () => answer(200, SHELL_OK);
    fireEvent.click(button("Check again"));
    await screen.findByRole("note");
    expect(paths()).toEqual([AGENT, SHELL]);
  });

  it("opens a new terminal after the shell ended", async () => {
    serve();
    open();
    await openShell();
    await screen.findByRole("note");
    act(() => terminals.get(SHELL)?.onStatus?.("disconnected"));
    fireEvent.click(button("Open the shell again"));
    await waitFor(() => expect(terminals.get(SHELL)?.mounts).toBe(2));
  });

  it("ends the signed-in view on a 401", async () => {
    serve({ shell: () => answer(401, { error: "unauthorized" }) });
    open();
    await openShell();
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Agent" })).toBeNull());
  });

  it("hides the Owner shell tab when owner_shell_enabled is false", async () => {
    vi.stubGlobal("fetch", (url: string) => {
      if (url === `/api/sessions/${ID}`) {
        return Promise.resolve(answer(200, { session: session(), owner_shell_enabled: false }));
      }
      if (url === "/api/scout/item/o__r__7") {
        return Promise.resolve(
          answer(200, {
            item: item(),
            sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
          }),
        );
      }
      return new Promise<Response>(() => undefined);
    });
    open();
    await screen.findByText("Running");
    expect(screen.getByRole("tab", { name: "Agent" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Owner shell" })).toBeNull();
  });
});

it("sends a chat session to its chat page, which has no tabs or session card", async () => {
  serve({ session: session({ kind: "chat" }) });
  open();
  expect(await screen.findByTestId("chat-view")).toBeTruthy();
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByTestId("terminal")).toBeNull();
});

it("waits for the session kind before mounting a socket view", async () => {
  let resolveSession!: (response: Response) => void;
  vi.stubGlobal("fetch", (url: string) => {
    if (url === `/api/sessions/${ID}`)
      return new Promise<Response>((resolve) => {
        resolveSession = resolve;
      });
    return new Promise<Response>(() => undefined);
  });
  open();
  expect(screen.queryByTestId("terminal")).toBeNull();
  expect(screen.queryByTestId("chat-view")).toBeNull();
  // Every later look at the session finds the same kind.
  await act(async () => resolveSession(answer(200, { session: session({ kind: "chat" }) })));
  await waitFor(() => expect(terminals.has(AGENT)).toBe(false));
});

it("displays live token and cost estimate line in WorkView header", async () => {
  vi.stubGlobal("fetch", (url: string) => {
    if (url === `/api/sessions/${ID}`) {
      return Promise.resolve(answer(200, { session: session() }));
    }
    if (url === "/api/scout/item/o__r__7") {
      return Promise.resolve(
        answer(200, {
          item: item(),
          sync: { last_ok_at: null, last_error: null, commit: null, schema: "ok" },
        }),
      );
    }
    if (url === `/api/usage/session/${ID}`) {
      return Promise.resolve(
        answer(200, {
          disclaimer: "API-equivalent estimate at public per-token prices. Not your bill.",
          prices: { version: 1, hash: "abc123456789", newest_checked: "2026-12-17", stale: false },
          session_id: ID,
          summary: {
            input_tokens: 1000,
            cache_read_tokens: 500,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            output_tokens: 250,
            reasoning_tokens: 0,
            web_search_requests: 0,
            total_tokens: 1750,
            cost_usd: 0.1234,
            known_count: 1,
            unknown_count: 0,
          },
          by_model: [],
          skipped: { unparsed: 0, unknown_shape: 0 },
        }),
      );
    }
    return new Promise<Response>(() => undefined);
  });
  open();
  const usageLine = await screen.findByTestId("work-usage-line");
  expect(usageLine.textContent).toContain("1,750 tokens");
  expect(usageLine.textContent).toContain("$0.12");
  expect(usageLine.textContent).toContain(
    "API-equivalent estimate at public per-token prices. Not your bill.",
  );
});

describe("work view: ended session terminal state", () => {
  it("shows Session ended with exit code and History link without opening a terminal for an already-exited session", async () => {
    serve({
      session: session({
        status: "exited",
        ended_at: "2026-12-01T00:05:00.000Z",
        exit_code: 0,
        end_reason: "exited",
      }),
    });
    open();
    expect(await screen.findByText("Session ended")).toBeTruthy();
    expect(screen.getByText("Exit code 0")).toBeTruthy();
    expect(screen.queryByText("Disconnected")).toBeNull();
    expect(paths()).toEqual([]);
    const agentPanel = screen.getByRole("tabpanel", { name: "Agent" });
    const historyLink = within(agentPanel).getByRole("link", { name: "History" });
    expect(historyLink.getAttribute("href")).toBe("/history");
  });

  it("shows end reason for an already-ended session stopped by the owner", async () => {
    serve({
      session: session({
        status: "ended",
        ended_at: "2026-12-01T00:05:00.000Z",
        exit_code: null,
        end_reason: "stopped",
      }),
    });
    open();
    expect(await screen.findByText("Session ended")).toBeTruthy();
    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(paths()).toEqual([]);
  });

  it("keeps the terminal mounted read-only when a session ends after displaying output", async () => {
    serve({
      post: () =>
        answer(200, {
          session: session({
            status: "ended",
            ended_at: "2026-12-01T00:01:00.000Z",
            exit_code: null,
            end_reason: "stopped",
          }),
        }),
    });
    open();
    await screen.findByText("Running");
    expect(paths()).toEqual([AGENT]);
    act(() => {
      terminals.get(AGENT)?.onOutput?.();
    });
    fireEvent.click(button("Stop session"));
    await screen.findByText("Ended");
    // Terminal stays mounted in read-only ended mode so the final screen remains visible.
    expect(paths()).toEqual([AGENT]);
    const termEl = screen.getByTestId("terminal");
    expect(termEl.getAttribute("data-ended")).toBe("yes");
    expect(termEl.getAttribute("data-ended-detail")).toBe("Stopped");
  });

  it("formats exit codes and end reasons clearly", () => {
    expect(formatSessionEndDetail({ status: "exited", exit_code: 0, end_reason: "exited" })).toBe(
      "Exit code 0",
    );
    expect(formatSessionEndDetail({ status: "exited", exit_code: 2, end_reason: "exited" })).toBe(
      "Exit code 2",
    );
    expect(
      formatSessionEndDetail({ status: "exited", exit_code: null, end_reason: "exited" }),
    ).toBe("Process exited");
    expect(
      formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: "stopped" }),
    ).toBe("Stopped");
    expect(formatSessionEndDetail({ status: "ended", exit_code: 0, end_reason: "stopped" })).toBe(
      "Stopped (exit code 0)",
    );
    expect(
      formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: "attach_timeout" }),
    ).toBe("Timed out waiting to be opened");
    expect(
      formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: "unattended" }),
    ).toBe("Stopped after being left unattended");
    expect(
      formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: "start_failed" }),
    ).toBe("Agent failed to start");
    expect(formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: "lost" })).toBe(
      "Session lost",
    );
    expect(
      formatSessionEndDetail({ status: "ended", exit_code: null, end_reason: null }),
    ).toBeNull();
  });
});
