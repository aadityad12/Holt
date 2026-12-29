// @vitest-environment jsdom
import type { ChatModelsResponse, ProjectDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, type InitialEntry } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewChatPage } from "../src/components/NewChatPage.js";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function show(coarse: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: coarse && query === "(pointer: coarse)",
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(
    <MemoryRouter>
      <NewChatPage
        catalog={null}
        onPreference={() => {}}
        onStarted={() => Promise.resolve()}
        onUnauthorized={() => {}}
      />
    </MemoryRouter>,
  );
  return screen.getByRole("textbox", { name: "Message" });
}

describe("new chat composer", () => {
  it("tells a keyboard user what Enter does", () => {
    const message = show(false);
    const hint = screen.getByText("Enter to send · Shift+Enter for a new line");
    expect(message.getAttribute("aria-describedby")).toBe(hint.id);
  });

  it("gives no keyboard hint by touch, where Enter is a new line", () => {
    const message = show(true);
    expect(screen.queryByText(/Enter to send/)).toBeNull();
    expect(message.hasAttribute("aria-describedby")).toBe(false);
  });
});

const claude = {
  provider: "claude",
  label: "Claude",
  models: [{ id: "default", display_name: "Default", supported_efforts: [] }],
  default_model: "default",
  default_effort: null,
  source: "default" as const,
};

function showCatalog(
  catalog: ChatModelsResponse,
  next: ChatModelsResponse = catalog,
  { projects = [], entry = "/new" }: { projects?: ProjectDto[]; entry?: InitialEntry } = {},
) {
  const onRefresh = vi.fn();
  const answer = (body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  const post = vi.fn<(body: unknown) => Promise<Response>>(() =>
    Promise.resolve(new Response(JSON.stringify({ error: "Try again later." }), { status: 503 })),
  );
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    if (url === "/api/chat/models") return answer(next);
    if (url === "/api/sessions" && init?.method === "POST") {
      return post(JSON.parse(String(init.body)) as unknown);
    }
    return answer({ projects });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(
    <MemoryRouter initialEntries={[entry]}>
      <NewChatPage
        catalog={catalog}
        onCatalogRefresh={onRefresh}
        onPreference={() => {}}
        onStarted={() => Promise.resolve()}
        onUnauthorized={() => {}}
      />
    </MemoryRouter>,
  );
  return { onRefresh, post };
}

describe("new chat without a provider", () => {
  it("says what to set up and asks again, keeping the draft", async () => {
    const refreshed = { providers: [claude], last_choice: null };
    const { onRefresh } = showCatalog({ providers: [], last_choice: null }, refreshed);
    const message = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    fireEvent.change(message, { target: { value: "keep me" } });
    expect(screen.getByText(/Chat is not set up/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /model/i })).toBeTruthy();
    expect(screen.queryByText(/Chat is not set up/)).toBeNull();
    expect(message.value).toBe("keep me");
    expect(onRefresh).toHaveBeenCalledExactlyOnceWith(refreshed);
  });

  it("gives each provider's reason", () => {
    showCatalog({
      providers: [{ ...claude, unavailable: "its command cannot run a chat" }],
      last_choice: null,
    });
    expect(screen.getByText("Claude: its command cannot run a chat")).toBeTruthy();
  });
});

describe("new chat at Full access", () => {
  it("says what that means beside Send", async () => {
    showCatalog({ providers: [claude], last_choice: null });
    const line = await screen.findByText(
      "Full access: scripts can run and go online without asking.",
    );
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-describedby")).toBe(
      line.id,
    );
  });
});

describe("the read-only starter", () => {
  const catalog = {
    providers: [
      { ...claude, unavailable: "Not installed" },
      { ...claude, provider: "codex-work", kind: "codex" as const, label: "Codex" },
    ],
    last_choice: { provider: "claude", model: "default", effort: null },
  };
  const starter = "Try a read-only task";
  const composer = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

  it("puts a task in the composer and sends it only when asked", async () => {
    const { post } = showCatalog(catalog);
    fireEvent.click(await screen.findByRole("button", { name: starter }));

    expect(composer().value).toContain("sample notes");
    expect(document.activeElement).toBe(composer());
    expect(screen.getByText("Read only")).toBeTruthy();
    expect(screen.queryByText(/scripts can run and go online/)).toBeNull();
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(composer(), { target: { value: "" } });
    fireEvent.change(composer(), { target: { value: "Summarize these notes." } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Try again later.");
    expect(post).toHaveBeenCalledExactlyOnceWith({
      source: "general",
      request_id: expect.any(String),
      provider: "codex-work",
      model: "default",
      effort: null,
      message: "Summarize these notes.",
      permission: "read",
    });
  });

  it("keeps the edited draft at Read only after leaving and returning", async () => {
    showCatalog(catalog);
    fireEvent.click(await screen.findByRole("button", { name: starter }));
    fireEvent.change(composer(), { target: { value: "My own notes" } });
    cleanup();

    showCatalog(catalog);
    await screen.findByText("Read only");
    expect(composer().value).toBe("My own notes");
    expect(screen.queryByRole("button", { name: starter })).toBeNull();
  });

  it.each([
    {
      condition: "an existing project",
      projects: [
        {
          id: "project-0123abcd",
          name: "Notes",
          repo: null,
          dir: "/srv/agent/oss-contrib/project-0123abcd",
          created_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
    {
      condition: "an inbox draft",
      entry: { pathname: "/new", state: { prefillMessage: "Inbox" } },
    },
    { condition: "a saved draft", saved: "Keep writing" },
    { condition: "no available provider", unavailable: true },
  ])("is hidden with $condition", async ({ saved, unavailable, ...options }) => {
    if (saved !== undefined) window.localStorage.setItem("holt-new-chat-draft", saved);
    const models = unavailable
      ? { providers: [catalog.providers[0]!], last_choice: null }
      : catalog;
    showCatalog(models, models, options);
    await waitFor(() => {
      expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Project" }).disabled).toBe(
        false,
      );
    });
    expect(screen.queryByRole("button", { name: starter })).toBeNull();
  });
});
