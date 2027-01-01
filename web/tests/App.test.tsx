// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyProjectsChanged } from "../src/use-projects.js";
import { UnauthorizedError } from "../src/api.js";
import { App } from "../src/App.js";
import { stubPhone } from "./fixtures/phone.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const okStatus = async () => ({
  version: "0.1.0",
  uptime_seconds: 65,
  database: { state: "ok" as const, schema_version: 3 },
});

const okScout = async () => ({
  generated_at: "2026-12-03T00:00:00Z",
  to_do: 0,
  note: "",
  login: "owner",
  submit_url: "https://scout.example.com",
  inbox: [],
  in_flight: [],
  limits: { featured: 3, summary: 200 },
  portfolio: {
    merged_prs: 0,
    open_prs: 0,
    projects_with_merged_pr: 0,
    total_projects: 0,
  },
  log: { actions: [], runs: [] },
  sync: {
    last_ok_at: "2026-12-03T00:00:00Z",
    last_error: null,
    commit: "abc123",
    schema: "ok" as const,
  },
});

/** One of the apps, in the strip that is there on every page. */
const app = (name: string) =>
  within(screen.getByRole("navigation", { name: "Apps" })).getByRole("link", { name });
const systemPage = (name: string) =>
  within(screen.getByRole("navigation", { name: "System pages" })).getByRole("link", { name });

describe("App without Scout", () => {
  afterEach(cleanup);

  const missing: ("data_repo" | "data_branch" | "tool_repo")[] = [
    "data_repo",
    "data_branch",
    "tool_repo",
  ];
  const noSessions = async () => ({ max_sessions: 2, providers: [], sessions: [] });

  it("has a dashboard with no Scout on it", async () => {
    const loadScout = async () => ({
      ...(await okScout()),
      generated_at: null,
      not_connected: { missing, had_data: false },
    });
    render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={loadScout}
        loadSessions={noSessions}
      />,
    );
    expect(await screen.findByText(/Nothing is running/)).toBeTruthy();
    expect(screen.queryByText(/scout/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();

    fireEvent.click(app("Chat"));
    fireEvent.click(screen.getByRole("link", { name: "All work & projects" }));
    expect((await screen.findByText(/^Start a/)).textContent).toBe("Start a new chat.");
  });

  it("lets the owner retry a failed session check without Scout", async () => {
    const loadSessions = vi.fn(noSessions).mockRejectedValueOnce(new Error("offline"));
    render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={async () => ({
          ...(await okScout()),
          generated_at: null,
          not_connected: { missing, had_data: false },
        })}
        loadSessions={loadSessions}
      />,
    );
    expect(await screen.findByText("Unable to load sessions.")).toBeTruthy();
    expect(screen.queryByText(/Checking what's running/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Nothing is running/)).toBeTruthy();
  });

  it("says on the dashboard that the setting is gone, above the old feed", async () => {
    const loadScout = async () => ({
      ...(await okScout()),
      not_connected: { missing, had_data: true },
    });
    render(<App initialEntries={["/dashboard"]} loadStatus={okStatus} loadScout={loadScout} />);
    expect(await screen.findByRole("heading", { name: "Scout is not connected" })).toBeTruthy();
    expect(screen.getByText("Nothing needs you")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
  });
});

describe("the unified shell", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  const at = (path: string) =>
    render(
      <App
        initialEntries={[path]}
        loadStatus={async () => ({ ...(await okStatus()), apps: ["applier"] })}
        loadScout={okScout}
        loadSessions={async () => ({ max_sessions: 2, providers: [], sessions: [] })}
      />,
    );
  const shell = () => document.querySelector<HTMLElement>(".app-shell--unified")!;

  it.each([
    ["/new", "Chat", "open"],
    ["/work", "Chat", "open"],
    ["/projects/project-00000001", "Chat", "open"],
    ["/usage", "System", "open"],
    ["/usage/limits", "System", "open"],
    ["/history", "System", "open"],
    ["/evaluations", "System", "open"],
    ["/inbox", "Inbox", "none"],
    ["/applier", "Applier", "none"],
    ["/arena", "Arena", "none"],
  ])("marks the app of %s, with a sidebar only where there is one", async (path, name, sidebar) => {
    at(path);
    expect((await screen.findByRole("link", { name: "Applier" })).title).toBe("Applier");
    const current = [...document.querySelectorAll(".app-strip [aria-current]")];
    expect(current.map((link) => link.getAttribute("aria-label"))).toEqual([name]);
    expect(shell().dataset["sidebar"]).toBe(sidebar);
    expect(document.querySelectorAll(".app-sidebar")).toHaveLength(sidebar === "none" ? 0 : 1);
  });

  it("closes the sidebar of Chat and remembers it", () => {
    at("/new");
    fireEvent.click(screen.getByRole("button", { name: "Hide Chat sidebar" }));
    expect(shell().dataset["sidebar"]).toBe("collapsed");
    cleanup();
    at("/new");
    expect(screen.getByRole("button", { name: "Show Chat sidebar" })).toBeTruthy();
    // System has no button to close it with.
    fireEvent.click(app("System"));
    expect(shell().dataset["sidebar"]).toBe("open");
  });

  const palette = () => screen.queryByRole("dialog", { name: "Search and commands" });
  it.each([{ ctrlKey: true }, { metaKey: true }])(
    "opens and closes the search with %j and K, and gives the focus back",
    async (modifier) => {
      at("/arena");
      const link = app("Inbox");
      link.focus();
      const press = (target: Element = document.activeElement!) =>
        fireEvent.keyDown(target, { key: "k", ...modifier });
      expect(press(), "the browser's own search bar stays shut").toBe(false);
      const field = within(palette()!).getByRole("searchbox");
      await waitFor(() => expect(document.activeElement).toBe(field));
      press();
      expect(palette()).toBeNull();
      expect(document.activeElement).toBe(link);

      press();
      fireEvent.change(within(palette()!).getByRole("searchbox"), { target: { value: "limits" } });
      fireEvent.keyDown(within(palette()!).getByRole("searchbox"), { key: "Enter" });
      expect(palette()).toBeNull();
      expect(systemPage("Limits").getAttribute("aria-current")).toBe("page");
    },
  );

  it("leaves Ctrl+K to a terminal, and other keys with K to the browser", () => {
    at("/new");
    const terminal = document.createElement("div");
    terminal.className = "terminal";
    document.body.append(terminal);
    fireEvent.keyDown(terminal, { key: "k", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, shiftKey: true });
    expect(palette()).toBeNull();
    terminal.remove();
  });

  it("has one bar for all apps on a phone, under a line that names the open one", async () => {
    stubPhone();
    at("/new");
    const bar = () => screen.getByRole("navigation", { name: "Primary" });
    const top = () => document.querySelector(".mobile-topbar")!;
    expect(screen.queryByRole("navigation", { name: "Apps" })).toBeNull();
    expect(document.querySelector(".app-sidebar")).toBeNull();
    expect(top().textContent).toContain("Chat");
    await waitFor(() => expect(top().querySelector(".sync-indicator")).toBeNull());

    const before = [...bar().children].map((item) => item.textContent);
    expect(before).toEqual(["Chat", "Scout", "Inbox", "Applier", "More"]);
    fireEvent.click(within(bar()).getByRole("link", { name: "Scout" }));
    expect(top().textContent).toContain("Scout");
    expect([...bar().children].map((item) => item.textContent)).toEqual(before);
    expect(
      within(screen.getByRole("navigation", { name: "Scout" }))
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Picks", "Replies", "Chats", "New"]);
    fireEvent.click(within(bar()).getByRole("link", { name: "Inbox" }));
    expect(screen.queryByRole("navigation", { name: "Scout" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search and commands" }));
    expect(palette()).toBeTruthy();
  });

  it("says on a phone that Holt cannot be reached", async () => {
    stubPhone();
    render(
      <App
        initialEntries={["/new"]}
        loadStatus={async () => Promise.reject(new Error("offline"))}
        loadScout={okScout}
      />,
    );
    expect(await screen.findByText("Offline")).toBeTruthy();
  });
});

describe("App shell layout, routing, and styles", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders Holt shell, navigation tabs, and direct <a href='/audit'> link", () => {
    render(<App initialEntries={["/dashboard"]} loadStatus={okStatus} loadScout={okScout} />);
    expect(screen.getByRole("link", { name: "Holt" }).getAttribute("href")).toBe("/new");
    for (const name of ["Chat", "Scout", "Inbox", "Arena", "System"]) {
      expect(app(name)).toBeTruthy();
    }
    expect(app("System").getAttribute("aria-current")).toBe("page");
    expect(systemPage("Activity").getAttribute("aria-current")).toBe("page");
    expect(systemPage("Audit").getAttribute("href")).toBe("/audit");
  });

  it("opens into a new chat, with the dashboard in System", async () => {
    render(<App initialEntries={["/"]} loadStatus={okStatus} loadScout={okScout} />);
    expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Dashboard" })).toBeNull();
    expect(screen.getByRole("link", { name: "New chat" }).className).toContain("active");
    expect(app("Chat").getAttribute("aria-current")).toBe("page");

    fireEvent.click(app("System"));
    fireEvent.click(systemPage("Activity"));
    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(app("Chat").getAttribute("aria-current")).toBeNull();
    expect(screen.queryByRole("link", { name: "New chat" })).toBeNull();
  });

  it("routes /dashboard, /picks, /work, /work/:id, and fallback * (no client /pair route)", async () => {
    const loadSpy = vi.fn(okStatus);
    render(<App initialEntries={["/dashboard"]} loadStatus={loadSpy} loadScout={okScout} />);
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    await waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(app("Scout"));
    expect(screen.getByRole("heading", { name: "Picks" })).toBeTruthy();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(app("Chat"));
    fireEvent.click(screen.getByRole("link", { name: "All work & projects" }));
    expect(screen.getByRole("heading", { name: "Work" })).toBeTruthy();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    cleanup();
    render(<App initialEntries={["/work/job-42"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Session not found" })).toBeTruthy();
    expect(screen.getByText(/no session “job-42”/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "See all sessions" }).getAttribute("href")).toBe(
      "/work",
    );

    cleanup();
    class StubWebSocket {
      binaryType = "blob";
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("WebSocket", StubWebSocket);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
    try {
      // Never answers, so that the page stays at loading.
      vi.stubGlobal("fetch", () => new Promise(() => undefined));
      render(<App initialEntries={["/work/holt-0a1b2c3d"]} loadStatus={okStatus} />);
      expect(await screen.findByRole("heading", { name: "Session holt-0a1b2c3d" })).toBeTruthy();
      expect(screen.getByText("Loading the session…")).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }

    cleanup();
    render(<App initialEntries={["/pair"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();

    cleanup();
    render(<App initialEntries={["/no-such-page"]} loadStatus={okStatus} />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
  });

  it("renders null immediately when client-side route navigation hits UnauthorizedError", async () => {
    const scoutSpy = vi
      .fn<() => ReturnType<typeof okScout>>()
      .mockImplementationOnce(okScout)
      .mockRejectedValueOnce(new UnauthorizedError());

    const { container } = render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={scoutSpy}
        loadSessions={async () => ({ sessions: [], providers: [], max_sessions: 4 })}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("0.1.0")).toBeTruthy();
    });

    fireEvent.click(app("Scout"));
    await waitFor(() => {
      expect(container.innerHTML).toBe("");
    });
  });

  it("renders the update-available reload prompt when a new service worker is waiting", () => {
    const onApplyUpdate = vi.fn();
    render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={okScout}
        updateAvailable={true}
        onApplyUpdate={onApplyUpdate}
      />,
    );
    expect(screen.getByText("Update available")).toBeTruthy();
    const btn = screen.getByRole("button", { name: "Reload Holt" });
    fireEvent.click(btn);
    expect(onApplyUpdate).toHaveBeenCalledOnce();
  });

  it("defines scout colour role CSS variables and responsive phone breakpoint", () => {
    const tokens = readFileSync(resolve(WEB_DIR, "src/styles/tokens.css"), "utf8");
    const css = readFileSync(resolve(WEB_DIR, "src/styles/app.css"), "utf8");
    for (const token of [
      "--ink:",
      "--muted:",
      "--line:",
      "--red:",
      "--accent:",
      "--on-accent:",
      "--bg:",
      "--surface:",
    ]) {
      expect(tokens).toContain(token);
    }
    expect(css).toContain("@media (max-width: 640px)");
  });

  it("lets long feed text and badges wrap, and keeps deep-linked cards below the top bar", () => {
    const css = readFileSync(resolve(WEB_DIR, "src/styles/app.css"), "utf8");
    const rule = (selector: string) =>
      css.slice(css.indexOf(`\n${selector} {`)).split("}", 1)[0] ?? "";
    for (const selector of [".feed-recent", ".feed-recent-row"]) {
      expect(rule(selector)).toContain("overflow-wrap: anywhere");
      expect(rule(selector)).toContain("word-break: break-word");
    }
    expect(rule(".badge")).toContain("white-space: normal");
    expect(rule(".badge")).toContain("max-width: 100%");
    expect(rule(".badge")).toContain("overflow-wrap: anywhere");
    expect(rule(".feed-card")).toContain("scroll-margin-top: 4.5rem");
  });

  const oneItemScout = async () => ({
    ...(await okScout()),
    inbox: [
      {
        id: "ready",
        label: "Ready",
        items: [{ key: "o/r#1", slug: "o__r__1", headline: "Dashboard item" }],
      },
    ],
  });

  const okRuns = {
    workflows: { act: [], nightly: [], track: [] },
    runs: [],
    polled_at: null,
    poll_interval_seconds: 60,
    last_error: null,
    nightly_dispatch: null,
  };

  const pendingEntry = (status: "running" | "succeeded") => ({
    id: 1,
    key: "o/r#1",
    action: "later",
    dispatched_at: "2026-12-03T00:00:00Z",
    run_id: null,
    run_url: null,
    status,
    finished_at: null,
    error: null,
  });

  it.each([
    ["/api/status", "/api/scout"],
    ["/api/scout", "/api/status"],
    ["/api/runs", "/api/scout"],
    ["/api/pending", "/api/scout"],
    ["/api/scout", "/api/runs"],
    ["/api/scout", "/api/pending"],
  ])("stays unmounted when %s answers 401 before %s answers 200", async (denied, delayed) => {
    const bodies: Record<string, unknown> = {
      "/api/status": await okStatus(),
      "/api/scout": await oneItemScout(),
      "/api/runs": okRuns,
      "/api/pending": { pending: [] },
    };
    let release = (): void => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let delayedRead = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === denied) {
        return new Response("{}", { status: 401 });
      }
      await gate;
      return {
        status: 200,
        ok: true,
        json: async () => {
          delayedRead ||= url === delayed;
          return bodies[url];
        },
      } as unknown as Response;
    });
    const replaceSpy = vi.fn();
    vi.stubGlobal("location", { ...window.location, replace: replaceSpy });
    try {
      const { container } = render(<App initialEntries={["/dashboard"]} />);
      await waitFor(() => {
        expect(container.innerHTML).toBe("");
      });
      expect(replaceSpy).toHaveBeenCalledWith("/pair");

      await act(async () => {
        release();
        await new Promise((done) => setTimeout(done, 0));
      });
      expect(delayedRead, `${delayed} was read`).toBe(true);
      expect(container.innerHTML).toBe("");
      expect(replaceSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the earlier feed and warns when a refetch fails", async () => {
    const loadScout = vi
      .fn<() => ReturnType<typeof oneItemScout>>()
      .mockImplementationOnce(oneItemScout)
      .mockImplementationOnce(oneItemScout)
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(oneItemScout);
    const loadSessions = vi.fn(async () => ({
      sessions: [],
      providers: [{ name: "claude", supports_read_only: false, problems: [] }],
      max_sessions: 2,
    }));
    render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={loadScout}
        loadSessions={loadSessions}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Dashboard item")).toBeTruthy();
    });
    expect(screen.queryByText("Couldn't refresh activity feed.")).toBeNull();

    fireEvent.click(app("Scout"));
    fireEvent.click(app("System"));
    fireEvent.click(systemPage("Activity"));
    await waitFor(() => {
      expect(screen.getByText("Couldn't refresh activity feed.")).toBeTruthy();
    });
    expect(screen.getByText("Dashboard item")).toBeTruthy();
  });

  it("clears the highlight when router navigation drops the #slug", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    window.history.replaceState(null, "", "/#o__r__1");
    try {
      const { container } = render(<App loadStatus={okStatus} loadScout={oneItemScout} />);
      await waitFor(() => {
        expect(container.querySelector(".feed-card--highlighted")).not.toBeNull();
      });

      fireEvent.click(systemPage("Activity"));
      await waitFor(() => {
        expect(container.querySelector(".feed-card--highlighted")).toBeNull();
      });
      expect(screen.getByText("Dashboard item")).toBeTruthy();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("performs ONLY GET requests when mounting the dashboard feed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/status") {
        return new Response(JSON.stringify(await okStatus()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/scout") {
        const payload = await okScout();
        return new Response(
          JSON.stringify({
            ...payload,
            inbox: [
              {
                id: "ready",
                label: "Ready",
                items: [{ key: "o/r#1", slug: "o__r__1", headline: "Dashboard item" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/runs") {
        return jsonResponse(okRuns);
      }
      if (url === "/api/pending") {
        return jsonResponse({ pending: [] });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [], providers: [], max_sessions: 2 });
      }
      // For the count beside Scout, which every page has.
      if (url === "/api/scout/pulls") {
        return jsonResponse({ available: true, pulls: [] });
      }
      if (url === "/api/scout/item/o__r__1") {
        return jsonResponse({
          item: { key: "o/r#1", slug: "o__r__1", headline: "Dashboard item" },
          sync: {
            last_ok_at: "2026-12-03T00:00:00Z",
            last_error: null,
            commit: "abc123",
            schema: "ok",
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    render(<App initialEntries={["/dashboard"]} />);
    await waitFor(() => {
      expect(screen.getByText("Dashboard item")).toBeTruthy();
    });

    await waitFor(() => {
      expect(fetchSpy.mock.calls.map(([input]) => String(input)).sort()).toEqual([
        "/api/pending",
        "/api/runs",
        "/api/scout",
        "/api/scout/pulls",
        "/api/sessions",
        "/api/status",
      ]);
    });
    for (const [, init] of fetchSpy.mock.calls) {
      expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
    }
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  it("marks live pending actions, polls while one runs, and then reloads the feed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let status: "running" | "succeeded" = "running";
      const loadPending = vi.fn(async () => ({ pending: [pendingEntry(status)] }));
      const loadScout = vi.fn(oneItemScout);
      const loadRuns = vi.fn(async () => okRuns);
      const { container } = render(
        <App
          initialEntries={["/dashboard"]}
          loadStatus={okStatus}
          loadScout={loadScout}
          loadRuns={loadRuns}
          loadPending={loadPending}
        />,
      );
      await waitFor(() => {
        expect(container.querySelector(".badge--pending")).not.toBeNull();
      });
      expect(loadScout).toHaveBeenCalledTimes(1);

      status = "succeeded";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      await waitFor(() => {
        expect(container.querySelector(".badge--pending")).toBeNull();
      });
      expect(loadScout).toHaveBeenCalledTimes(2);

      // Idle now: the next look is a minute away.
      const calls = loadRuns.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(loadRuns).toHaveBeenCalledTimes(calls);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(loadRuns).toHaveBeenCalledTimes(calls + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [200, { ok: true, dispatch: { ...pendingEntry("running"), dispatched_at: "now" } }],
    [502, { ok: false, error: "GitHub refused the request (503)" }],
  ])("reads the runs again after Run again answers %d", async (status, body) => {
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [], max_sessions: 3, providers: [] });
      }
      if (url === "/api/run-again") return jsonResponse(body, status);
      if (url === "/api/status") return jsonResponse(await okStatus());
      if (url === "/api/scout") return jsonResponse(await okScout());
      if (url === "/api/runs") return jsonResponse(okRuns);
      return jsonResponse({ pending: [] });
    });
    render(<App initialEntries={["/dashboard"]} />);
    const button = screen.getByRole("button", { name: "Run again" }) as HTMLButtonElement;
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
    fireEvent.click(button);
    expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Run again" }));
    });
    await waitFor(() => {
      expect(requests.filter((request) => request === "GET /api/runs")).toHaveLength(2);
    });
    expect(requests.filter((request) => request.startsWith("POST"))).toEqual([
      "POST /api/run-again",
    ]);
    if (status === 502) {
      expect(screen.getByRole("alert").textContent).toBe("GitHub refused the request (503)");
    }
  });

  it("unmounts when Run again answers 401", async () => {
    const onRunAgain = vi.fn(async () => {
      throw new UnauthorizedError();
    });
    const loadRuns = vi.fn(async () => okRuns);
    const { container } = render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={okScout}
        loadRuns={loadRuns}
        loadPending={async () => ({ pending: [] })}
        onRunAgain={onRunAgain}
      />,
    );
    const button = screen.getByRole("button", { name: "Run again" }) as HTMLButtonElement;
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
    fireEvent.click(button);
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" }),
      );
    });
    expect(container.innerHTML).toBe("");
    expect(loadRuns).toHaveBeenCalledOnce();
  });

  /** A loader that never answers, and the signals it was given. */
  function hanging() {
    const signals: AbortSignal[] = [];
    const load = (signal: AbortSignal): Promise<never> => {
      signals.push(signal);
      return new Promise<never>(() => {});
    };
    return { signals, load };
  }

  async function confirmRunAgain() {
    const button = screen.getByRole("button", { name: "Run again" }) as HTMLButtonElement;
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
    fireEvent.click(button);
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" }),
      );
    });
  }

  it("stops polling and unmounts when an interval poll answers 401", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let denied = false;
      const loadRuns = vi.fn(async () => {
        if (denied) throw new UnauthorizedError();
        return okRuns;
      });
      const pending = hanging();
      const loadPending = vi.fn((signal: AbortSignal) =>
        denied ? pending.load(signal) : Promise.resolve({ pending: [] }),
      );
      const { container } = render(
        <App
          initialEntries={["/dashboard"]}
          loadStatus={okStatus}
          loadScout={okScout}
          loadRuns={loadRuns}
          loadPending={loadPending}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("0.1.0")).toBeTruthy();
      });

      denied = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(container.innerHTML).toBe("");
      expect(loadRuns).toHaveBeenCalledTimes(2);
      expect(pending.signals.map((signal) => signal.aborted)).toEqual([true]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(loadRuns).toHaveBeenCalledTimes(2);
      expect(loadPending).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the requests still open when it unmounts", async () => {
    const status = hanging();
    const scout = hanging();
    const runs = hanging();
    const pending = hanging();
    const view = render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={status.load}
        loadScout={scout.load}
        loadRuns={runs.load}
        loadPending={pending.load}
      />,
    );
    const signals = () =>
      [status, scout, runs, pending].flatMap((loader) => loader.signals.map((s) => s.aborted));
    expect(signals()).toEqual([false, false, false, false]);
    view.unmount();
    expect(signals()).toEqual([true, true, true, true]);
  });

  it("aborts an open Run again when it unmounts, and reads no runs after it", async () => {
    let abandon = (): void => {};
    const signals: AbortSignal[] = [];
    const onRunAgain = (signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<never>((_done, fail) => {
        abandon = () => fail(new Error("aborted"));
      });
    };
    const loadRuns = vi.fn(async () => okRuns);
    const view = render(
      <App
        initialEntries={["/dashboard"]}
        loadStatus={okStatus}
        loadScout={okScout}
        loadRuns={loadRuns}
        loadPending={async () => ({ pending: [] })}
        onRunAgain={onRunAgain}
      />,
    );
    await confirmRunAgain();
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    view.unmount();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    await act(async () => {
      abandon();
    });
    expect(loadRuns).toHaveBeenCalledOnce();
  });

  it("aborts the reload after a run ended when it unmounts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let status: "running" | "succeeded" = "running";
      const reload = hanging();
      const loadScout = vi.fn((signal: AbortSignal) =>
        status === "running" ? okScout() : reload.load(signal),
      );
      const view = render(
        <App
          initialEntries={["/dashboard"]}
          loadStatus={okStatus}
          loadScout={loadScout}
          loadRuns={async () => okRuns}
          loadPending={async () => ({ pending: [pendingEntry(status)] })}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("0.1.0")).toBeTruthy();
      });
      status = "succeeded";
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(reload.signals.map((signal) => signal.aborted)).toEqual([false]);
      view.unmount();
      expect(reload.signals.map((signal) => signal.aborted)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still loads under StrictMode, which mounts twice", async () => {
    const signals: AbortSignal[] = [];
    render(
      <StrictMode>
        <App
          initialEntries={["/dashboard"]}
          loadStatus={(signal) => {
            signals.push(signal);
            return okStatus();
          }}
          loadScout={okScout}
          loadRuns={async () => okRuns}
          loadPending={async () => ({ pending: [] })}
        />
      </StrictMode>,
    );
    await waitFor(() => {
      expect(screen.getByText("0.1.0")).toBeTruthy();
    });
    expect(signals.at(-1)!.aborted).toBe(false);
  });

  it("does not refetch sessions, models, or projects on every route switch, and refreshes them on return or change", async () => {
    const counts = { sessions: 0, models: 0, projects: 0 };
    const modelCatalog = {
      providers: [
        {
          provider: "claude",
          label: "Claude",
          models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: [] }],
          default_model: "sonnet",
          default_effort: null,
          source: "cli" as const,
        },
      ],
      last_choice: null,
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/status") return jsonResponse(await okStatus());
      if (url === "/api/scout") return jsonResponse(await okScout());
      if (url === "/api/scout/pulls") return jsonResponse({ available: true, pulls: [] });
      if (url === "/api/pending") return jsonResponse({ pending: [] });
      if (url === "/api/sessions") {
        counts.sessions += 1;
        return jsonResponse({ sessions: [], providers: [], max_sessions: 4 });
      }
      if (url === "/api/chat/models") {
        counts.models += 1;
        return jsonResponse(modelCatalog);
      }
      if (url === "/api/projects") {
        counts.projects += 1;
        return jsonResponse({ projects: [] });
      }
      if (url.startsWith("/api/usage")) {
        return jsonResponse({
          summary: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            cost_usd: 0,
            unknown_count: 0,
          },
          by_day: [],
          by_month: [],
          by_provider: [],
          by_model: [],
          by_project: [],
          by_session: [],
          skipped: { unparsed: 0, unknown_shape: 0 },
          prices: {
            version: "1",
            oldest_checked: null,
            newest_checked: "2026-12-01",
            stale: false,
          },
          has_active_sessions: false,
        });
      }
      return jsonResponse({});
    });

    render(<App initialEntries={["/new"]} />);
    await waitFor(() => {
      expect(counts).toEqual({ sessions: 1, models: 1, projects: 1 });
    });

    // Switching across routes must not re-read sessions, models, or projects while fresh.
    fireEvent.click(screen.getByRole("link", { name: "All work & projects" }));
    fireEvent.click(app("Scout"));
    fireEvent.click(app("System"));
    fireEvent.click(app("Chat"));
    await new Promise((done) => setTimeout(done, 20));
    expect(counts).toEqual({ sessions: 1, models: 1, projects: 1 });

    // Adding/renaming/removing a project refreshes projects immediately.
    await act(async () => {
      notifyProjectsChanged();
    });
    await waitFor(() => {
      expect(counts.projects).toBe(2);
    });
    expect(counts.sessions).toBe(1);
    expect(counts.models).toBe(1);

    // Coming back to the tab refreshes sessions, models (e.g. sign-in change), and projects.
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => {
      expect(counts).toEqual({ sessions: 2, models: 2, projects: 3 });
    });
  });
});
