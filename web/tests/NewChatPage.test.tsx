// @vitest-environment jsdom
import type { ChatModelsResponse } from "@holt/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewChatPage } from "../src/components/NewChatPage.js";

afterEach(() => {
  cleanup();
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
  initialState?: unknown,
) {
  const onRefresh = vi.fn();
  const answer = (body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  const fetch = vi.fn((url: string) =>
    String(url).includes("/api/chat/models") ? answer(next) : answer({ projects: [] }),
  );
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(
    <MemoryRouter initialEntries={[{ pathname: "/", state: initialState }]}>
      <NewChatPage
        catalog={catalog}
        onCatalogRefresh={onRefresh}
        onPreference={() => {}}
        onStarted={() => Promise.resolve()}
        onUnauthorized={() => {}}
      />
    </MemoryRouter>,
  );
  return onRefresh;
}

describe("new chat without a provider", () => {
  it("says what to set up and asks again, keeping the draft", async () => {
    const refreshed = { providers: [claude], last_choice: null };
    const onRefresh = showCatalog({ providers: [], last_choice: null }, refreshed);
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

describe("new chat from Arena setup", () => {
  it("picks the model and effort, puts extra instructions in the box, and names uncarried parts", async () => {
    const providers = [
      {
        ...claude,
        models: [
          {
            id: "opus",
            display_name: "Opus 5.6",
            supported_efforts: ["low", "medium", "high"] as const,
          },
          {
            id: "sonnet",
            display_name: "Sonnet 5.6",
            supported_efforts: ["low", "medium", "high"] as const,
          },
        ],
        default_model: "opus",
      },
    ];
    showCatalog(
      {
        providers: providers.map((p) => ({
          ...p,
          models: p.models.map((m) => ({ ...m, supported_efforts: [...m.supported_efforts] })),
        })),
        last_choice: null,
      },
      undefined,
      {
        modelChoice: { provider: "claude", model: "sonnet", effort: "medium" },
        prefillMessage: "Write tests before editing production code.",
        prefillNote: "Not carried over to chat: the review skill and the reviewer helper.",
      },
    );
    expect(screen.getByRole("button", { name: "Choose model: Sonnet 5.6" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose effort level: Medium" })).toBeTruthy();
    const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    expect(box.value).toBe("Write tests before editing production code.");
    fireEvent.change(box, { target: { value: "Edited by owner." } });
    expect(box.value).toBe("Edited by owner.");
    expect(
      screen.getByText("Not carried over to chat: the review skill and the reviewer helper."),
    ).toBeTruthy();
  });
});
