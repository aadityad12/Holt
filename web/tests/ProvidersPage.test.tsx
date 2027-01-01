// @vitest-environment jsdom
import type { ProviderReadinessState, ProviderStatusDto } from "@holt/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { ProvidersPage } from "../src/components/ProvidersPage.js";
import { stubApi } from "./fixtures/api.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function provider(
  name: "claude" | "codex" | "gemini",
  state: ProviderReadinessState,
  more: Partial<ProviderStatusDto> = {},
): ProviderStatusDto {
  return {
    provider: name,
    kind: name,
    label: { claude: "Claude", codex: "Codex", gemini: "Gemini" }[name],
    state,
    checked_at: new Date().toISOString(),
    models_count: 3,
    ...more,
  };
}

const signedOut = provider("codex", "signed_out", {
  detail: "Not signed in. On the host, run: holt providers login codex",
  sign_in_command: "holt providers login codex",
});

const row = (name: string) => screen.getByRole("button", { name: `Check ${name}` }).closest("li")!;

function show() {
  const onChanged = vi.fn();
  const onUnauthorized = vi.fn();
  render(<ProvidersPage onChanged={onChanged} onUnauthorized={onUnauthorized} />);
  return { onChanged, onUnauthorized };
}

describe("providers page", () => {
  it.each([
    ["ready", "Ready"],
    ["signed_out", "Sign in required"],
    ["sign_in_expired", "Sign-in expired"],
    ["not_installed", "Not installed"],
    ["unsupported_account", "Unsupported account"],
    ["unknown", "Status unavailable"],
  ] as const)("shows %s as “%s”", async (state, label) => {
    stubApi({ "GET /api/providers": { providers: [provider("claude", state)] } });
    show();
    expect(await screen.findByText(label)).toBeTruthy();
  });

  it("gives the sign-in commands only where a sign-in is needed", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    stubApi({ "GET /api/providers": { providers: [provider("claude", "ready"), signedOut] } });
    show();
    await screen.findByText("Ready");
    expect(within(row("Claude")).queryByText(/holt providers login/)).toBeNull();
    expect(within(row("Codex")).getByText("holt providers login codex")).toBeTruthy();
    fireEvent.click(within(row("Codex")).getByRole("button", { name: "Copy sign-in command" }));
    expect(writeText).toHaveBeenCalledWith("holt providers login codex");
    expect(await screen.findByRole("button", { name: "Copied sign-in command" })).toBeTruthy();
  });

  it("checks one provider, shows what came back and has the models read again", async () => {
    let finish: (answer: Response) => void = () => {};
    const api = stubApi({
      "GET /api/providers": { providers: [signedOut, provider("claude", "ready")] },
      "POST /api/providers/codex/check": () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    });
    const { onChanged } = show();
    await screen.findByText("Sign in required");
    fireEvent.click(screen.getByRole("button", { name: "Check Codex" }));
    expect(within(row("Codex")).getByText("Checking…")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Check Codex" }).disabled).toBe(
      true,
    );
    finish(
      Response.json({
        provider: "codex",
        ok: true,
        state: "ready",
        detail: "Codex is signed in and ready.",
        duration_ms: 900,
        models_count: 5,
      }),
    );
    expect(await screen.findByText("Codex is signed in and ready.")).toBeTruthy();
    expect(within(row("Codex")).getByText("Ready")).toBeTruthy();
    expect(row("Codex").textContent).toContain("5 models");
    expect(within(row("Codex")).queryByText("holt providers login codex")).toBeNull();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(api.of("POST", "/api/providers/codex/check")).toMatchObject([
      { body: {}, contentType: "application/json" },
    ]);
  });

  it("finds the command when a check says a ready provider is signed out", async () => {
    let asked = 0;
    stubApi({
      "GET /api/providers": () =>
        Response.json({ providers: [asked++ === 0 ? provider("codex", "ready") : signedOut] }),
      "POST /api/providers/codex/check": {
        provider: "codex",
        ok: false,
        state: "signed_out",
        detail: "Not signed in.",
        duration_ms: 5,
      },
    });
    show();
    await screen.findByText("Ready");
    fireEvent.click(screen.getByRole("button", { name: "Check Codex" }));
    expect(await screen.findByText("holt providers login codex")).toBeTruthy();
    expect(screen.getByText("Still not signed in.")).toBeTruthy();
    expect(screen.getByText("Sign in required")).toBeTruthy();
  });

  it("keeps the state it knew when a check fails", async () => {
    stubApi({
      "GET /api/providers": { providers: [provider("claude", "ready")] },
      "POST /api/providers/claude/check": () => new Response("{}", { status: 500 }),
    });
    const { onChanged } = show();
    await screen.findByText("Ready");
    fireEvent.click(screen.getByRole("button", { name: "Check Claude" }));
    expect((await screen.findByRole("alert")).textContent).toContain("did not finish");
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("asks the box again on Refresh", async () => {
    const api = stubApi({
      "GET /api/providers": { providers: [signedOut] },
      "GET /api/providers?refresh=1": { providers: [provider("codex", "ready")] },
    });
    const { onChanged } = show();
    await screen.findByText("Sign in required");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(api.of("GET", "/api/providers?refresh=1")).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("can be asked again after a failure, and says when nothing is set up", async () => {
    const api = stubApi({ "GET /api/providers": () => new Response("{}", { status: 500 }) });
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("Unable to load the providers.");
    api.answers["GET /api/providers"] = { providers: [] };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No chat provider is set up/)).toBeTruthy();
  });

  it("reports a session that has ended", async () => {
    stubApi({ "GET /api/providers": () => new Response("{}", { status: 401 }) });
    const { onUnauthorized } = show();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledOnce());
  });

  it("is a page of System", async () => {
    stubApi({ "GET /api/providers": { providers: [provider("claude", "ready")] } });
    render(<App initialEntries={["/providers"]} />);
    expect(await screen.findByRole("heading", { name: "Providers" })).toBeTruthy();
    const nav = within(screen.getByRole("navigation", { name: "System pages" }));
    expect(nav.getByRole("link", { current: "page" }).textContent).toBe("Providers");
  });
});
