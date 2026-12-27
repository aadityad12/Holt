// @vitest-environment jsdom
import type { InboxItem, ScoutSummaryResponse, SessionsResponse } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubPhone } from "./fixtures/phone.js";
import { openRows } from "./rows.js";
import { ApiResponseError } from "../src/api.js";
import { PicksList } from "../src/components/PicksList.js";
import { briefingSections } from "../src/pick-helpers.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeScout(
  items: InboxItem[],
  overrides: Partial<ScoutSummaryResponse> = {},
): ScoutSummaryResponse {
  return {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: items.length,
    note: "",
    login: "owner",
    submit_url: "https://scout.example.com",
    snooze_days: 3,
    enabled_actions: ["later", "skip", "pair"],
    inbox: [{ id: "ready", label: "Ready", items }],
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
      commit: "abc",
      schema: "ok",
    },
    ...overrides,
  };
}

function item(overrides: Partial<InboxItem> & { key: string; slug: string }): InboxItem {
  return {
    headline: "Fix the bug",
    repo: "o/r",
    status: "suggested",
    mode: "draft",
    ...overrides,
  };
}

const chatSessionsFixture = (): SessionsResponse => {
  const base = sessionsFixture();
  return {
    ...base,
    providers: base.providers.map((provider) => ({ ...provider, chat: true })),
  };
};

function sessionJson(id: string, kind: "terminal" | "chat") {
  return JSON.stringify({
    session: {
      id,
      key: "o/r#1",
      slug: "o__r__1",
      repo: "o/r",
      mode: "draft",
      kind,
      provider: "claude",
      title: null,
      tmux_name: id,
      status: "running",
      started_at: "2026-12-03T00:00:00Z",
      agent_started_at: null,
      ended_at: null,
      exit_code: null,
      end_reason: null,
      started_by: "owner",
      unattended_since: null,
      own_changed: false,
      own_changed_at: null,
      own_banner: null,
      viewers: 0,
    },
  });
}

const sessionsFixture = (): SessionsResponse => ({
  max_sessions: 2,
  providers: [
    {
      name: "claude",
      supports_read_only: true,
      problems: [],
      modes: ["draft", "pair", "own"],
    },
  ],
  sessions: [],
});

function renderPicks(
  props: Partial<React.ComponentProps<typeof PicksList>> & { items?: InboxItem[] },
) {
  const items = props.items ?? [item({ key: "o/r#1", slug: "o__r__1" })];
  const scout = props.scout ?? makeScout(items);
  const result = render(
    <MemoryRouter initialEntries={["/picks"]}>
      <Routes>
        <Route
          path="/picks"
          element={
            <PicksList
              stage="find"
              scout={scout}
              pending={props.pending ?? []}
              sessions={props.sessions === undefined ? sessionsFixture() : props.sessions}
              // Opened rows read their item; most tests are about something else.
              loadItem={() => new Promise<never>(() => undefined)}
              {...props}
            />
          }
        />
        <Route path="/work/:id" element={<div data-testid="work-route">Work view</div>} />
        <Route path="/work/:id/chat" element={<div data-testid="chat-route">Chat view</div>} />
      </Routes>
    </MemoryRouter>,
  );
  openRows(result.container);
  return result;
}

function listFilesRecursive(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

describe("PicksList", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("labels Later from snooze_days in the API, handles singular 1 day, and never uses 60 days", () => {
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1" })], { snooze_days: 3 }),
    });
    expect(screen.getByRole("button", { name: "Later (3 days)" })).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain("60 days");

    cleanup();
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1" })], { snooze_days: 1 }),
    });
    expect(screen.getByRole("button", { name: "Later (1 day)" })).toBeTruthy();
  });

  it("sends POST /api/actions with exact { key, action: 'later' } via fetch and awaits refresh before unlocking", async () => {
    let releaseRefresh!: () => void;
    const onRefreshPending = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          pending: {
            id: 7,
            key: "o/r#9",
            action: "later",
            dispatched_at: "2026-12-03T00:00:00Z",
            run_id: null,
            run_url: null,
            status: "dispatched",
            finished_at: null,
            error: null,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    renderPicks({
      items: [item({ key: "o/r#9", slug: "o__r__9" })],
      onRefreshPending,
    });

    const laterBtn = screen.getByRole("button", { name: "Later (3 days)" }) as HTMLButtonElement;
    fireEvent.click(laterBtn);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/actions");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ key: "o/r#9", action: "later" });

    // Stays busy/disabled while onRefreshPending is in-flight.
    await waitFor(() => {
      expect(onRefreshPending).toHaveBeenCalledOnce();
    });
    expect(laterBtn.disabled).toBe(true);

    await act(async () => {
      releaseRefresh();
    });
    await waitFor(() => {
      expect(laterBtn.disabled).toBe(false);
    });
  });

  it("enforces enabled_actions so no button can dispatch outside the allowlist, except claimed Work on it", () => {
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "ready" })], {
        enabled_actions: ["later"],
      }),
    });
    expect(screen.getByRole("button", { name: "Later (3 days)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Skip$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();

    cleanup();
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "suggested" })], {
        enabled_actions: ["skip"],
      }),
    });
    expect(screen.queryByRole("button", { name: /Later/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Skip$/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();

    cleanup();
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "approved" })], {
        enabled_actions: [],
      }),
    });
    expect(screen.queryByRole("button", { name: /Later/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();

    cleanup();
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "ready" })], {
        enabled_actions: undefined,
      }),
    });
    expect(screen.queryByRole("button", { name: /Later/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Fix the bug",
    ]);

    // Claimed items skip pair dispatch, so Work on it stays available even when pair is not enabled.
    cleanup();
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "claimed", mode: "pair" })], {
        enabled_actions: [],
      }),
    });
    expect(screen.queryByRole("button", { name: /Later/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip$/ })).toBeNull();
    expect(screen.getByText(/without sending a pair action/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Work on it with me" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows inline skip confirm, supports Cancel and Escape, and sends nothing until confirmed", async () => {
    const onSkip = vi.fn(async () => ({ ok: true as const, pending: {} as never }));
    renderPicks({ onSkip });
    const skipTrigger = screen.getByRole("button", { name: "Skip" });
    fireEvent.click(skipTrigger);
    expect(screen.getByText("Skip turns it down for good.")).toBeTruthy();
    expect(onSkip).not.toHaveBeenCalled();

    const group = screen.getByRole("group", { name: "Confirm skip" });
    fireEvent.keyDown(group, { key: "Escape" });
    expect(screen.queryByText("Skip turns it down for good.")).toBeNull();
    expect(onSkip).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    const reopened = screen.getByRole("group", { name: "Confirm skip" });
    await act(async () => {
      fireEvent.click(within(reopened).getByRole("button", { name: "Skip" }));
    });
    await waitFor(() => {
      expect(onSkip).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["suggested", true],
    ["ready", true],
    ["approved", true],
    ["claimed", false],
    ["snoozed", false],
  ] as const)("Later/Skip enabled=%s when status is %s", (status, enabled) => {
    renderPicks({ items: [item({ key: "o/r#1", slug: "o__r__1", status })] });
    const later = screen.queryByRole("button", { name: /Later/ });
    const skip = screen.queryByRole("button", { name: /^Skip$/ });
    if (enabled) {
      expect(later).toBeTruthy();
      expect(skip).toBeTruthy();
    } else {
      expect(later).toBeNull();
      expect(skip).toBeNull();
    }
  });

  it("shows Work on it for draft mode", () => {
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
    });
    expect(screen.getByRole("button", { name: "Work on it" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Work on it with me" })).toBeNull();
  });

  it("shows Work on it with me for pair and guide modes with the pair note and no background controls", () => {
    for (const mode of ["pair", "guide"] as const) {
      renderPicks({
        items: [item({ key: "o/r#1", slug: "o__r__1", mode, status: "ready" })],
      });
      expect(screen.getByRole("button", { name: "Work on it with me" })).toBeTruthy();
      expect(
        screen.getByText("You write every post. The agent starts when you open its chat."),
      ).toBeTruthy();
      expect(screen.queryByText(/Run in background/i)).toBeNull();
      expect(screen.queryByText(/Start unattended/i)).toBeNull();
      cleanup();
    }
  });

  it("shows Work on it with me and exact own note for own mode when a read-only provider exists", () => {
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "own", status: "ready" })],
    });
    expect(screen.getByRole("button", { name: "Work on it with me" })).toBeTruthy();
    expect(
      screen.getByText("This project bans AI-written code, so the agent does not write code."),
    ).toBeTruthy();
    expect(screen.queryByText(/Run in background/i)).toBeNull();
    expect(screen.queryByText(/Start unattended/i)).toBeNull();
  });

  it("lets briefing.mode override stale top-level item.mode and refuses unknown modes without failing open", () => {
    renderPicks({
      items: [
        item({
          key: "o/r#1",
          slug: "o__r__1",
          status: "ready",
          mode: "draft",
          briefing: { mode: "own" },
        }),
      ],
    });
    expect(screen.getByRole("button", { name: "Work on it with me" })).toBeTruthy();
    expect(
      screen.getByText("This project bans AI-written code, so the agent does not write code."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Submit on scout.example.com" })).toBeNull();

    cleanup();
    renderPicks({
      items: [
        item({
          key: "o/r#2",
          slug: "o__r__2",
          status: "ready",
          mode: "own",
          briefing: { mode: "mystery" },
        }),
      ],
    });
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "Submit on scout.example.com" })).toBeNull();
    expect(screen.getByText(/unrecognized project mode/i)).toBeTruthy();

    cleanup();
    renderPicks({
      items: [
        item({
          key: "o/r#3",
          slug: "o__r__3",
          status: "ready",
          mode: undefined,
          briefing: { mode: 123 },
        }),
      ],
    });
    expect(screen.queryByRole("button", { name: /Work on it/ })).toBeNull();
    expect(screen.getByText(/unrecognized project mode/i)).toBeTruthy();
  });

  it("allows codex (supports_read_only: false) for pair, and disables Work with reason when no provider fits", async () => {
    const codexOnly: SessionsResponse = {
      max_sessions: 2,
      providers: [
        {
          name: "codex",
          supports_read_only: false,
          problems: [
            "provider codex cannot run own sessions: it has no read-only mode (supports_read_only is false)",
          ],
        },
      ],
      sessions: [],
    };
    const onStartWork = vi.fn(async () => ({
      session: { id: "holt-aabbccdd" } as never,
    }));

    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "pair", status: "ready" })],
      sessions: codexOnly,
      onStartWork,
    });
    const pairBtn = screen.getByRole("button", { name: "Work on it with me" }) as HTMLButtonElement;
    expect(pairBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(pairBtn);
    });
    expect(onStartWork).toHaveBeenCalledWith("o/r#1", "codex", expect.any(AbortSignal));

    cleanup();
    renderPicks({
      items: [item({ key: "o/r#2", slug: "o__r__2", mode: "own", status: "ready" })],
      sessions: codexOnly,
    });
    const ownBtn = screen.getByRole("button", { name: "Work on it with me" }) as HTMLButtonElement;
    expect(ownBtn.disabled).toBe(true);
    expect(
      screen.getByText("No configured provider supports read-only own sessions."),
    ).toBeTruthy();

    cleanup();
    renderPicks({
      items: [item({ key: "o/r#3", slug: "o__r__3", mode: "draft", status: "ready" })],
      sessions: { max_sessions: 2, providers: [], sessions: [] },
    });
    const noProvBtn = screen.getByRole("button", { name: "Work on it" }) as HTMLButtonElement;
    expect(noProvBtn.disabled).toBe(true);
    expect(screen.getByText("No agent provider is configured.")).toBeTruthy();

    cleanup();
    renderPicks({
      items: [item({ key: "o/r#4", slug: "o__r__4", mode: "draft", status: "ready" })],
      sessions: null,
      sessionsError: true,
    });
    const errBtn = screen.getByRole("button", { name: "Work on it" }) as HTMLButtonElement;
    expect(errBtn.disabled).toBe(true);
    expect(screen.getByText("Session providers could not be loaded.")).toBeTruthy();
  });

  it("POSTs /api/sessions on Work on it and navigates to /work/<id>, handles errors, and aborts on unmount", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          session: {
            id: "holt-1234abcd",
            key: "o/r#1",
            slug: "o__r__1",
            repo: "o/r",
            mode: "draft",
            provider: "claude",
            title: null,
            tmux_name: "holt-1234abcd",
            status: "running",
            started_at: "2026-12-03T00:00:00Z",
            agent_started_at: null,
            ended_at: null,
            exit_code: null,
            end_reason: null,
            started_by: "owner",
            unattended_since: null,
            own_changed: false,
            own_changed_at: null,
            own_banner: null,
            viewers: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "Work on it" }));

    await waitFor(() => {
      expect(screen.getByTestId("work-route")).toBeTruthy();
    });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/sessions");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ key: "o/r#1", provider: "claude" });

    cleanup();
    vi.restoreAllMocks();

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "o/r already has an active session" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
    });
    fireEvent.click(screen.getByRole("button", { name: "Work on it" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("o/r already has an active session");
    });
    expect(screen.queryByTestId("work-route")).toBeNull();

    cleanup();
    vi.restoreAllMocks();

    let capturedSignal: AbortSignal | undefined;
    let resolveStart!: (value: { session: { id: string } }) => void;
    const onStartWork = vi.fn(
      (_key: string, _provider: string, signal: AbortSignal) =>
        new Promise<{ session: never }>((resolve) => {
          capturedSignal = signal;
          resolveStart = resolve as (value: { session: { id: string } }) => void;
        }),
    );
    const view = renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      onStartWork,
    });
    fireEvent.click(screen.getByRole("button", { name: "Work on it" }));
    expect(capturedSignal?.aborted).toBe(false);
    view.unmount();
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      resolveStart({ session: { id: "holt-99999999" } });
    });
    expect(screen.queryByTestId("work-route")).toBeNull();
  });

  it("POSTs { key, provider, kind: 'chat' } on the main button and opens /work/<id>/chat", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(sessionJson("holt-1234abcd", "chat"), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      sessions: chatSessionsFixture(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Work on it" }));
    await waitFor(() => {
      expect(screen.getByTestId("chat-route")).toBeTruthy();
    });
    expect(screen.queryByTestId("work-route")).toBeNull();
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("/api/sessions");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      key: "o/r#1",
      provider: "claude",
      kind: "chat",
    });
  });

  it("keeps Open in terminal as a secondary option next to the main chat button", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(sessionJson("holt-1234abcd", "terminal"), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      sessions: chatSessionsFixture(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Open in terminal" }));
    await waitFor(() => {
      expect(screen.getByTestId("work-route")).toBeTruthy();
    });
    expect(screen.queryByTestId("chat-route")).toBeNull();
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ key: "o/r#1", provider: "claude" });
  });

  it("falls back to terminal-only when no chat provider fits the mode", () => {
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
    });
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.getByRole("button", { name: "Work on it" })).toBeTruthy();
    cleanup();

    const base = chatSessionsFixture();
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "own", status: "ready" })],
      sessions: {
        ...base,
        providers: base.providers.map((provider) => ({ ...provider, modes: ["draft"] })),
      },
    });
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    cleanup();

    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "pair", status: "ready" })],
      sessions: chatSessionsFixture(),
    });
    expect(screen.getByRole("button", { name: "Work on it with me" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in terminal" })).toBeTruthy();
  });

  it("disables both chat and terminal buttons while a start or pending action runs", async () => {
    let resolveStart!: (value: never) => void;
    const onStartWork = vi.fn(
      () =>
        new Promise<never>((resolve) => {
          resolveStart = resolve;
        }),
    );
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      sessions: chatSessionsFixture(),
      onStartWork,
    });
    const chatBtn = screen.getByRole("button", { name: "Work on it" }) as HTMLButtonElement;
    fireEvent.click(chatBtn);
    expect(onStartWork).toHaveBeenCalledWith("o/r#1", "claude", expect.any(AbortSignal), "chat");
    expect(chatBtn.disabled).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Open in terminal" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await act(async () => {
      resolveStart(undefined as never);
    });
    cleanup();

    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      sessions: chatSessionsFixture(),
      pending: [
        {
          id: 1,
          key: "o/r#1",
          action: "later",
          dispatched_at: "2026-12-03T00:00:00Z",
          run_id: null,
          run_url: null,
          status: "running",
          finished_at: null,
          error: null,
        },
      ],
    });
    expect((screen.getByRole("button", { name: "Work on it" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("links an active chat session to /work/<id>/chat and opens existing session on 409", async () => {
    const base = chatSessionsFixture();
    const active = (kind: "terminal" | "chat") => ({
      ...base,
      sessions: [
        {
          ...(JSON.parse(sessionJson("holt-0123abcd", kind))
            .session as SessionsResponse["sessions"][number]),
          key: "o/r#1",
        },
      ],
    });
    renderPicks({
      stage: "work",
      items: [item({ key: "o/r#1", slug: "o__r__1", status: "ready" })],
      sessions: active("chat"),
    });
    expect(screen.getByRole("link", { name: "Open chat" }).getAttribute("href")).toBe(
      "/work/holt-0123abcd/chat",
    );
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    cleanup();

    renderPicks({
      stage: "work",
      items: [item({ key: "o/r#1", slug: "o__r__1", status: "ready" })],
      sessions: active("terminal"),
    });
    expect(screen.getByRole("link", { name: "Open work view" }).getAttribute("href")).toBe(
      "/work/holt-0123abcd",
    );
    cleanup();

    // When a stale client gets 409 because an active session already exists for this pick, open it.
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "o/r already has an active session" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(active("chat")), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", mode: "draft", status: "ready" })],
      sessions: chatSessionsFixture(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Work on it" }));
    await waitFor(() => {
      expect(screen.getByTestId("chat-route")).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["dispatched", "running"] as const)(
    "disables Later, Skip, and Work on it while a pending action is %s",
    (status) => {
      renderPicks({
        pending: [
          {
            id: 1,
            key: "o/r#1",
            action: "later",
            dispatched_at: "2026-12-03T00:00:00Z",
            run_id: null,
            run_url: null,
            status,
            finished_at: null,
            error: null,
          },
        ],
      });
      const badge = screen.getByText(/Waiting for GitHub \(act: later/);
      expect(badge.getAttribute("role")).toBeNull();
      expect((screen.getByRole("button", { name: /Later/ }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect((screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect(
        (screen.getByRole("button", { name: "Work on it" }) as HTMLButtonElement).disabled,
      ).toBe(true);
    },
  );

  it("hides an older failed row when a newer succeeded row exists, matching keys case-insensitively", () => {
    renderPicks({
      items: [item({ key: "Owner/Repo#001", slug: "owner__repo__1" })],
      pending: [
        {
          id: 5,
          key: "owner/repo#1",
          action: "later",
          dispatched_at: "2026-12-03T01:00:00Z",
          run_id: 100,
          run_url: "https://github.com/o/r/actions/runs/100",
          status: "succeeded",
          finished_at: "2026-12-03T01:01:00Z",
          error: null,
        },
        {
          id: 4,
          key: "OWNER/REPO#1",
          action: "later",
          dispatched_at: "2026-12-03T00:00:00Z",
          run_id: 99,
          run_url: "https://github.com/o/r/actions/runs/99",
          status: "failed",
          finished_at: "2026-12-03T00:01:00Z",
          error: "old failure",
        },
      ],
    });
    expect(screen.queryByText("old failure")).toBeNull();
    expect(screen.queryByRole("link", { name: "View run on GitHub" })).toBeNull();
  });

  it("shows a failed pending action with safe GitHub link and rejects unsafe run_url values", () => {
    renderPicks({
      pending: [
        {
          id: 2,
          key: "o/r#1",
          action: "skip",
          dispatched_at: "2026-12-02T00:00:00Z",
          run_id: 99,
          run_url: "https://github.com/o/r/actions/runs/99",
          status: "failed",
          finished_at: "2026-12-02T00:05:00Z",
          error: "workflow failed",
        },
      ],
    });
    expect(screen.getByText("workflow failed")).toBeTruthy();
    const link = screen.getByRole("link", { name: "View run on GitHub" }) as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/o/r/actions/runs/99");
    expect(link.rel).toContain("noopener");

    for (const badUrl of ["javascript:alert(1)", "https://evil.example/o/r/actions/runs/99"]) {
      cleanup();
      renderPicks({
        pending: [
          {
            id: 3,
            key: "o/r#1",
            action: "skip",
            dispatched_at: "2026-12-02T00:00:00Z",
            run_id: 99,
            run_url: badUrl,
            status: "failed",
            finished_at: "2026-12-02T00:05:00Z",
            error: "workflow failed",
          },
        ],
      });
      expect(screen.queryByRole("link", { name: "View run on GitHub" })).toBeNull();
    }
  });

  it("renders metadata and all five briefing sections (including array walkthrough/plan_steps/risks) safely", async () => {
    const payload = {
      item: {
        key: "o/r#1",
        slug: "o__r__1",
        briefing: {
          summary: '<img src=x onerror="alert(1)"> hello',
          why: "Fits your Python stack.",
          walkthrough: ["Inspect parser", "Update handler"],
          plan_steps: [{ step: "Add regression test" }, "Run full suite"],
          risks: ["Breaking change if flag removed"],
        },
      },
      sync: makeScout([]).sync,
    };
    renderPicks({
      items: [
        item({
          key: "o/r#1",
          slug: "o__r__1",
          difficulty: "easy",
          time_estimate: "15m",
          field: { label: "Bug fix", why: "Good first issue" },
          briefing: { difficulty: "medium", time_estimate: "45m" },
        }),
      ],
      loadItem: vi.fn(async () => payload),
    });

    expect(screen.getByText("Bug fix")).toBeTruthy();
    expect(screen.getByText("Good first issue")).toBeTruthy();
    expect(screen.getByText("medium")).toBeTruthy();
    expect(screen.getByText("45m")).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByText("hello")).toBeTruthy();
    });
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("heading", { level: 4, name: "Summary" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Why" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Walkthrough" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Plan" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Risks" })).toBeTruthy();
    expect(screen.getByText("Fits your Python stack.")).toBeTruthy();
    expect(screen.getByText("Inspect parser")).toBeTruthy();
    expect(screen.getByText("Add regression test")).toBeTruthy();
    expect(screen.getByText("Breaking change if flag removed")).toBeTruthy();
    expect(screen.getByText("Run full suite").closest("ol")?.children).toHaveLength(2);
    expect(screen.getByText("Breaking change if flag removed").closest("ul")).toBeTruthy();
  });

  it("keeps the numbers of a plan that already has them, and a list that does not", () => {
    expect(
      briefingSections({ plan: ["1. Add a test", "2) Fix it"], risks: ["1. Not a step"] }),
    ).toEqual([
      { title: "Plan", markdown: "1. Add a test\n2) Fix it" },
      { title: "Risks", markdown: "- 1. Not a step" },
    ]);
  });

  it("shows Submit link only for ready draft items with a valid https origin submit_url", () => {
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", status: "ready", mode: "draft" })],
    });
    const link = screen.getByRole("link", {
      name: "Submit on scout.example.com",
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://scout.example.com/#o__r__1");
    expect(link.rel).toContain("noopener");

    for (const badItem of [
      item({ key: "o/r#1", slug: "o__r__1", status: "suggested", mode: "draft" }),
      item({ key: "o/r#1", slug: "o__r__1", status: "approved", mode: "draft" }),
      item({ key: "o/r#1", slug: "o__r__1", status: "claimed", mode: "draft" }),
      item({ key: "o/r#1", slug: "o__r__1", status: "ready", mode: "pair" }),
      item({ key: "o/r#1", slug: "o__r__1", status: "ready", mode: "own" }),
    ]) {
      cleanup();
      renderPicks({ items: [badItem] });
      expect(screen.queryByRole("link", { name: "Submit on scout.example.com" })).toBeNull();
    }

    for (const submit_url of [
      "http://scout.example.com",
      "https://scout.example.com/path",
      undefined,
    ]) {
      cleanup();
      renderPicks({
        scout: makeScout(
          [item({ key: "o/r#1", slug: "o__r__1", status: "ready", mode: "draft" })],
          submit_url === undefined ? { submit_url: undefined } : { submit_url },
        ),
      });
      expect(screen.queryByRole("link", { name: "Submit on scout.example.com" })).toBeNull();
    }
  });

  it("names the submit link after the configured host", () => {
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", status: "ready", mode: "draft" })], {
        submit_url: "https://elsewhere.example:8443",
      }),
    });
    expect(
      screen.getByRole("link", { name: "Submit on elsewhere.example:8443" }).getAttribute("href"),
    ).toBe("https://elsewhere.example:8443/#o__r__1");
  });

  it("says that Scout is not connected and names only the missing settings", () => {
    const { container } = renderPicks({
      scout: makeScout([], {
        generated_at: null,
        not_connected: { missing: ["data_branch", "tool_repo"], had_data: false },
      }),
    });
    expect(screen.getByRole("heading", { name: "Scout is not connected" })).toBeTruthy();
    expect(container.querySelector("pre")?.textContent).toBe(
      'data_branch = "the-branch-with-the-data"\ntool_repo = "your-name/oss-scout"',
    );
    expect(screen.getByText(/two GitHub tokens/)).toBeTruthy();
    expect(screen.queryByText(/not synced|No picks right now/i)).toBeNull();
  });

  it("keeps showing the old picks when the setting is gone, and says they are old", () => {
    renderPicks({
      scout: makeScout([item({ key: "o/r#1", slug: "o__r__1", headline: "An old pick" })], {
        not_connected: { missing: ["data_repo", "data_branch", "tool_repo"], had_data: true },
      }),
    });
    expect(screen.getByRole("status").textContent).toContain(
      "Your picks are no longer updated, because Holt's config does not say where they come from. Nothing was deleted.",
    );
    expect(screen.getByText("An old pick")).toBeTruthy();
  });

  it("shows Open work view when a session is active, matching keys case-insensitively", () => {
    renderPicks({
      stage: "work",
      items: [item({ key: "Owner/Repo#1", slug: "Owner__Repo__1" })],
      sessions: {
        ...sessionsFixture(),
        sessions: [
          {
            id: "holt-0123abcd",
            key: "owner/repo#1",
            slug: "owner__repo__1",
            repo: "owner/repo",
            mode: "draft",
            provider: "claude",
            title: null,
            tmux_name: "holt-0123abcd",
            status: "running",
            started_at: "2026-12-03T00:00:00Z",
            agent_started_at: null,
            ended_at: null,
            exit_code: null,
            end_reason: null,
            started_by: "owner",
            unattended_since: null,
            own_changed: false,
            own_changed_at: null,
            own_banner: null,
            viewers: 1,
          },
        ],
      },
    });
    expect(screen.getByRole("link", { name: "Open work view" }).getAttribute("href")).toBe(
      "/work/holt-0123abcd",
    );
  });

  it("shows the groups to decide on under Find and the one in the works under Work, without doubles", () => {
    const scout = makeScout([], {
      inbox: [
        {
          id: "ready",
          label: "Ready",
          items: [item({ key: "o/r#1", slug: "o__r__1", headline: "Ready item" })],
        },
        {
          id: "pairing",
          label: "Pairing",
          items: [item({ key: "o/r#2", slug: "o__r__2", headline: "Pairing item" })],
        },
        {
          id: "briefings",
          label: "Briefings",
          items: [item({ key: "o/r#3", slug: "o__r__3", headline: "Briefing item" })],
        },
        {
          id: "snoozed",
          label: "Snoozed",
          items: [
            item({ key: "O/R#1", slug: "o__r__1", headline: "Duplicate in snoozed" }),
            item({
              key: "o/r#4",
              slug: "o__r__4",
              headline: "Snoozed item",
              status: "snoozed",
              snoozed_until: "2026-12-10T00:00:00Z",
            }),
          ],
        },
      ],
    });
    renderPicks({ scout });

    expect(screen.getByRole("heading", { level: 2, name: "Ready" })).toBeTruthy();
    expect(screen.queryByText("Pairing item")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Briefings" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Snoozed" })).toBeTruthy();

    expect(screen.getByRole("heading", { level: 3, name: "Ready item" })).toBeTruthy();
    expect(screen.queryByText("Duplicate in snoozed")).toBeNull();
    expect(screen.getByText("Snoozed until Dec 10")).toBeTruthy();

    cleanup();
    renderPicks({ scout, stage: "work" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Pairing",
    ]);
    expect(screen.getByText("Pairing item")).toBeTruthy();
  });

  it("finds a pick that moved on under Work, and says when nothing is in the works", async () => {
    const scout = makeScout([], {
      inbox: [
        { id: "pairing", label: "Pairing", items: [item({ key: "o/r#2", slug: "o__r__2" })] },
      ],
    });
    const list = (stage: "find" | "work", scoutData = scout) => (
      <PicksList stage={stage} scout={scoutData} pending={[]} sessions={sessionsFixture()} />
    );
    render(
      <MemoryRouter initialEntries={["/picks#o__r__2"]}>
        <Routes>
          <Route path="/picks" element={list("find")} />
          <Route path="/picks/work" element={list("work")} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { level: 2, name: "Pairing" })).toBeTruthy();
    cleanup();
    render(
      <MemoryRouter>
        {list("work", makeScout([item({ key: "o/r#1", slug: "o__r__1" })]))}
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "Nothing in the works" })).toBeTruthy();
  });

  it("shows sync-unavailable and schema-warning states instead of No picks right now", () => {
    renderPicks({
      scout: makeScout([], {
        generated_at: null,
        inbox: [],
        sync: { last_ok_at: null, last_error: null, commit: null, schema: "missing" },
      }),
    });
    expect(screen.queryByText("No picks right now")).toBeNull();
    expect(screen.getByText(/not synced yet/i)).toBeTruthy();

    cleanup();
    renderPicks({
      scout: makeScout([], {
        generated_at: null,
        inbox: [],
        sync: { last_ok_at: null, last_error: "fetch failed", commit: null, schema: "missing" },
      }),
    });
    expect(screen.queryByText("No picks right now")).toBeNull();
    expect(screen.getByText(/sync failed/i)).toBeTruthy();
    expect(screen.getByText("Last sync error: fetch failed")).toBeTruthy();

    cleanup();
    renderPicks({
      scout: makeScout([], {
        generated_at: null,
        inbox: [],
        sync: { last_ok_at: null, last_error: null, commit: null, schema: "schema_too_new" },
      }),
    });
    expect(screen.queryByText("No picks right now")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("newer than this Holt can read");
  });

  it("shows Submit PR for a ready draft when submit is enabled", async () => {
    const ready = item({
      key: "o/r#1",
      slug: "o__r__1",
      status: "ready",
      kind: "pr",
      patch: "+<script>alert(1)</script>",
      pr: { title: "Fix", body: "Keep this sentence.", disclosure: "Keep this sentence." },
    });
    renderPicks({
      items: [ready],
      scout: makeScout([ready], { enabled_actions: ["later", "skip", "submit"] }),
      loadItem: async () => ({ item: ready, sync: makeScout([]).sync }),
    });
    expect(await screen.findByRole("button", { name: "Submit PR" })).toBeTruthy();
    expect(screen.getByText("+<script>alert(1)</script>")).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
  });

  it("sends optional task_kind and skip_experiment when starting a chat", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(sessionJson("holt-abcdef12", "chat"), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const sessions: SessionsResponse = {
      ...chatSessionsFixture(),
      evaluation_task_kinds: ["docs", "bugfix"],
      running_experiments: [{ id: 2, name: "Docs A/B", variable: "model", task_kind: "docs" }],
    };
    renderPicks({ sessions });
    openRows();
    const select = screen.getByLabelText(/Kind of task/);
    fireEvent.change(select, { target: { value: "docs" } });
    const skipBox = screen.getByLabelText(/out of the experiment/);
    expect(screen.getByText(/Holt picks the model for the experiment “Docs A\/B”/)).toBeTruthy();
    fireEvent.click(skipBox);
    fireEvent.click(screen.getByRole("button", { name: /work/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const init = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      key: "o/r#1",
      provider: "claude",
      kind: "chat",
      task_kind: "docs",
      skip_experiment: true,
    });
  });

  it("never includes 60 days anywhere under web/src/", () => {
    const files = listFilesRecursive(resolve(WEB_DIR, "src"));
    expect(files.length).toBeGreaterThan(0);
    for (const path of files) {
      expect(readFileSync(path, "utf8"), path).not.toContain("60 days");
    }
  });
});

describe("PicksList on a wide screen", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("min-width"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const items = [
    item({ key: "o/r#1", slug: "o__r__1", headline: "First pick" }),
    item({ key: "o/r#2", slug: "o__r__2", headline: "Second pick" }),
  ];
  const open = (name: string) => screen.getByRole("button", { name });
  const pane = () => screen.getByRole("region", { name: /pick$/ });

  it("reads one pick beside the whole list, the first until another is chosen", () => {
    renderPicks({ items });
    expect(open("First pick").getAttribute("aria-current")).toBe("true");
    expect(within(pane()).getByRole("heading", { level: 2 }).textContent).toBe("First pick");
    expect(within(pane()).getByRole("button", { name: "Work on it" }).className).toBe(
      "btn-primary",
    );

    fireEvent.click(open("Second pick"));
    expect(open("First pick").getAttribute("aria-current")).toBe("false");
    expect(open("Second pick").getAttribute("aria-current")).toBe("true");
    expect(within(pane()).getByRole("heading", { level: 2 }).textContent).toBe("Second pick");
  });

  it("reads only what was opened, and keeps an unanswered question while another is read", () => {
    const loadItem = vi.fn(() => new Promise<never>(() => undefined));
    renderPicks({ items, loadItem });
    expect(loadItem.mock.calls.map(([slug]: unknown[]) => slug)).toEqual(["o__r__1"]);
    fireEvent.click(within(pane()).getByRole("button", { name: "Skip" }));
    fireEvent.click(open("Second pick"));
    expect(within(pane()).queryByRole("group", { name: "Confirm skip" })).toBeNull();
    fireEvent.click(open("First pick"));
    expect(within(pane()).getByRole("group", { name: "Confirm skip" })).toBeTruthy();
    expect(loadItem).toHaveBeenCalledTimes(2);
  });

  it("opens the pick the address names, and the first for a name it does not know", () => {
    const at = (path: string) =>
      render(
        <MemoryRouter initialEntries={[path]}>
          <PicksList
            stage="find"
            scout={makeScout(items)}
            pending={[]}
            sessions={sessionsFixture()}
            loadItem={() => new Promise<never>(() => undefined)}
          />
        </MemoryRouter>,
      );
    at("/picks#o__r__2");
    expect(open("Second pick").getAttribute("aria-current")).toBe("true");
    cleanup();
    at("/picks#gone");
    expect(open("First pick").getAttribute("aria-current")).toBe("true");
  });

  it("steps through the picks of every group with the arrows, Home and End", () => {
    const scrolled: Element[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    renderPicks({
      scout: makeScout(items, {
        inbox: [
          { id: "ready", label: "Ready", items: [items[0]!] },
          { id: "briefings", label: "Briefings", items: [items[1]!] },
        ],
      }),
    });
    const press = (name: string, key: string) => fireEvent.keyDown(open(name), { key });
    const reads = (name: string) => {
      expect(open(name).getAttribute("aria-current")).toBe("true");
      expect(document.activeElement).toBe(open(name));
      expect(within(pane()).getByRole("heading", { level: 2 }).textContent).toBe(name);
    };
    open("First pick").focus();

    for (const [from, key, to] of [
      ["First pick", "ArrowDown", "Second pick"],
      ["Second pick", "ArrowUp", "First pick"],
      ["First pick", "End", "Second pick"],
      ["Second pick", "Home", "First pick"],
    ] as const) {
      expect(press(from, key)).toBe(false);
      reads(to);
      expect(scrolled.at(-1)).toBe(open(to).closest(".pick-item"));
    }

    // Held at the end of the list, without scrolling the page.
    expect(press("First pick", "ArrowUp")).toBe(false);
    reads("First pick");
    // Keys that mean something else are left alone, as are keys outside the titles.
    expect(fireEvent.keyDown(open("First pick"), { key: "ArrowDown", altKey: true })).toBe(true);
    expect(press("First pick", "j")).toBe(true);
    expect(
      fireEvent.keyDown(within(pane()).getByRole("button", { name: "Skip" }), { key: "End" }),
    ).toBe(true);
    reads("First pick");
    expect(screen.getByText(/move between picks/)).toBeTruthy();
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it("puts sending first for a finished draft", () => {
    renderPicks({
      items: [item({ key: "o/r#1", slug: "o__r__1", status: "ready", headline: "A pick" })],
    });
    const actions = [...pane().querySelectorAll(".btn-primary, .btn-secondary")];
    expect(actions[0]!.textContent).toBe("Submit on scout.example.com");
    expect(pane().querySelectorAll(".btn-primary")).toHaveLength(1);
    expect(actions[0]!.className).toBe("btn-primary");
  });

  it("flags in the list what needs the owner, and explains it once, in the pane", () => {
    renderPicks({
      items,
      pending: [
        {
          id: 1,
          key: "o/r#1",
          action: "later",
          dispatched_at: "2026-12-03T00:00:00Z",
          run_id: null,
          run_url: null,
          status: "failed",
          finished_at: "2026-12-03T00:00:00Z",
          error: "GitHub said no.",
        },
      ],
    });
    expect(screen.getByText("The last action failed").closest(".pick-column")).not.toBeNull();
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "GitHub said no.",
    ]);
  });
});

describe("PicksList on a phone", () => {
  beforeEach(() => void stubPhone());
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const items = [
    item({ key: "o/r#1", slug: "o__r__1", headline: "First pick" }),
    item({ key: "o/r#2", slug: "o__r__2", headline: "Second pick" }),
  ];
  const open = (name: string) => screen.getByRole("button", { name });
  const read = () => screen.queryByRole("region", { name: /pick$/ });
  const at = (entries: string[]) => {
    const router = createMemoryRouter(
      [
        {
          path: "*",
          element: (
            <PicksList
              stage="find"
              scout={makeScout(items)}
              pending={[]}
              sessions={chatSessionsFixture()}
              loadItem={() => new Promise<never>(() => undefined)}
            />
          ),
        },
      ],
      { initialEntries: entries },
    );
    render(<RouterProvider router={router} />);
    return router;
  };

  it("shows the list first, and reads a pick on a page of its own with a way back", async () => {
    const router = at(["/dashboard", "/picks"]);
    expect(read()).toBeNull();

    fireEvent.click(open("Second pick"));
    expect(within(read()!).getByRole("heading", { level: 2 }).textContent).toBe("Second pick");
    expect(router.state.location.hash).toBe("#o__r__2");
    expect(document.activeElement).toBe(open("Picks"));

    fireEvent.click(open("Picks"));
    await waitFor(() => expect(read()).toBeNull());
    expect(router.state.location.hash).toBe("");
    expect(document.activeElement).toBe(open("Second pick"));

    // The list was gone back to, so that one more step leaves Picks.
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe("/dashboard");
  });

  it("closes the pick when one goes back, and opens the one the address names", async () => {
    const router = at(["/picks"]);
    fireEvent.click(open("First pick"));
    expect(read()).not.toBeNull();
    await act(() => router.navigate(-1));
    expect(read()).toBeNull();
    cleanup();

    // Opened by its address there is no list to go back to: it takes the place of the pick.
    const direct = at(["/dashboard", "/picks#o__r__1"]);
    expect(read()).not.toBeNull();
    fireEvent.click(open("Picks"));
    await waitFor(() => expect(read()).toBeNull());
    expect(direct.state.location.pathname).toBe("/picks");
    await act(() => direct.navigate(-1));
    expect(direct.state.location.pathname).toBe("/dashboard");
  });

  it("leaves the arrow keys to the page", () => {
    const router = at(["/picks"]);
    expect(fireEvent.keyDown(open("First pick"), { key: "ArrowDown" })).toBe(true);
    expect(router.state.location.hash).toBe("");
    expect(screen.queryByText(/move between picks/)).toBeNull();
  });

  it("keeps the terminal out of the row of what one decides", () => {
    at(["/picks#o__r__1"]);
    const actions = open("Work on it").closest(".pick-actions")!;
    expect([...actions.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Work on it",
      "Later (3 days)",
      "Skip",
    ]);
    expect(open("Open in terminal")).toBeTruthy();
  });
});

describe("whether the issue is still free", () => {
  afterEach(() => {
    cleanup();
  });

  const answer = (state: "free" | "maybe" | "taken" | "unknown", reason: string) => ({
    key: "o/r#1",
    state,
    reason,
    url: state === "unknown" ? null : "https://github.com/o/r/issues/1",
    checked_at: new Date().toISOString(),
  });
  const known = (entry: ReturnType<typeof answer>) => new Map([["o/r#1", entry]]);

  it("moves a taken pick under No longer available, with the reason and no Work button", () => {
    renderPicks({
      sessions: chatSessionsFixture(),
      items: [
        item({ key: "o/r#1", slug: "o__r__1", headline: "Gone" }),
        item({ key: "o/r#2", slug: "o__r__2", headline: "Still here" }),
      ],
      availability: known(answer("taken", "It is assigned to @ann.")),
    });
    const section = screen
      .getByRole("heading", { name: /No longer available/ })
      .closest("section")!;
    expect(within(section).getByText("Gone")).toBeTruthy();
    expect(within(section).queryByText("Still here")).toBeNull();
    expect(within(section).getByText(/assigned to @ann/)).toBeTruthy();
    expect(within(section).getByRole("link", { name: "See it on GitHub" })).toBeTruthy();
    expect(within(section).queryByRole("button", { name: /^Work/ })).toBeNull();
    expect(within(section).getByRole("button", { name: "Start anyway" })).toBeTruthy();
  });

  it("keeps a doubtful pick in its place and says why", () => {
    renderPicks({ availability: known(answer("maybe", "@ann asked to work on it.")) });
    expect(screen.queryByRole("heading", { name: /No longer available/ })).toBeNull();
    expect(screen.getByText(/@ann asked to work on it/)).toBeTruthy();
  });

  it.each([
    ["chat", chatSessionsFixture, /^Work/],
    ["terminal", chatSessionsFixture, "Open in terminal"],
  ] as const)(
    "shows a refused %s start, and starts the same kind anyway",
    async (kind, sessions, button) => {
      const refusal = answer("taken", "The issue was closed.");
      const onStartWork = vi
        .fn()
        .mockRejectedValueOnce(
          new ApiResponseError(409, refusal.reason, [], { availability: refusal }),
        )
        .mockResolvedValueOnce(JSON.parse(sessionJson("holt-1", kind)));
      renderPicks({ sessions: sessions(), onStartWork });
      fireEvent.click(screen.getByRole("button", { name: button }));
      expect((await screen.findByRole("alert")).textContent).toContain("The issue was closed.");
      fireEvent.click(screen.getByRole("button", { name: "Start anyway" }));
      await screen.findByTestId(kind === "chat" ? "chat-route" : "work-route");
      const last = onStartWork.mock.calls[1]!;
      expect(last[3]).toBe(kind === "chat" ? "chat" : undefined);
      expect(last[4]).toEqual({ start_anyway: true });
    },
  );
});
