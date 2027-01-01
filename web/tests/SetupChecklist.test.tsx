// @vitest-environment jsdom
import { startSessionRequestSchema, type SetupStatusDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { SetupChecklist } from "../src/components/SetupChecklist.js";
import { stubApi } from "./fixtures/api.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setup = (more: Partial<SetupStatusDto> = {}): SetupStatusDto => ({
  dismissed: false,
  has_paired_second_device: false,
  has_completed_chat: false,
  first_task_session_id: null,
  optional: { ntfy_configured: false, latex_enabled: true, scout_connected: false },
  public_origin: "https://box.example.com",
  ...more,
});

const provider = (state: string, more: object = {}) => ({
  provider: "claude",
  kind: "claude",
  label: "Claude",
  state,
  checked_at: new Date().toISOString(),
  models_count: 1,
  ...more,
});
const ready = { providers: [provider("ready")] };
const signedOut = {
  providers: [provider("signed_out", { sign_in_command: "holt providers login claude" })],
};

const model = (name: string, more: object = {}) => ({
  provider: name,
  kind: name,
  label: name,
  models: [{ id: "default", display_name: "Default", supported_efforts: [] }],
  default_model: "default",
  default_effort: null,
  source: "default",
  ...more,
});

const PROJECT = "project-0123abcd";
const project = {
  id: PROJECT,
  name: "ky",
  repo: "sindresorhus/ky",
  dir: "/work/ky",
  created_at: "2026-12-30T09:00:00.000Z",
  chat_mode: "own",
};
const SESSION = "holt-0123abcd";
const session = {
  id: SESSION,
  key: null,
  slug: null,
  repo: "sindresorhus/ky",
  title: "Explain the project",
  mode: "own",
  kind: "chat",
  provider: "claude",
  tmux_name: SESSION,
  status: "running",
  started_at: "2026-12-30T09:00:00.000Z",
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
};

function Pathname() {
  return <span data-testid="path">{useLocation().pathname}</span>;
}

function show(answers: Parameters<typeof stubApi>[0]) {
  const api = stubApi(answers);
  const props = {
    onProvidersChanged: vi.fn(),
    onStarted: vi.fn(async () => undefined),
    onUnauthorized: vi.fn(),
  };
  render(
    <MemoryRouter>
      <SetupChecklist {...props} />
      <Pathname />
    </MemoryRouter>,
  );
  return { api, ...props };
}

const card = () => screen.findByRole("region", { name: "Finish setting up" });
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const step = (title: string) =>
  screen.getByRole("heading", { level: 3, name: new RegExp(`^${title}`) }).closest("li")!;

describe("when the setup card is there", () => {
  it.each([
    ["nothing is done", signedOut, setup(), "0 of 3"],
    ["a provider is ready", ready, setup(), "1 of 3"],
    ["the phone is missing", ready, setup({ has_completed_chat: true }), "2 of 3"],
  ])("counts the steps when %s", async (_name, providers, status, count) => {
    show({ "GET /api/setup": status, "GET /api/providers": providers });
    expect(within(await card()).getByText(count)).toBeTruthy();
  });

  const finished = { has_completed_chat: true, has_paired_second_device: true };
  it.each<[string, Parameters<typeof stubApi>[0]]>([
    ["dismissed", { "GET /api/setup": setup({ dismissed: true }), "GET /api/providers": ready }],
    ["done", { "GET /api/setup": setup(finished), "GET /api/providers": ready }],
    ["done but for a provider that cannot be read", { "GET /api/setup": setup(finished) }],
    ["not known to an older server", { "GET /api/providers": ready }],
  ])("stays away when setup is %s", async (_name, answers) => {
    const { onUnauthorized } = show(answers);
    await settle();
    await settle();
    expect(screen.queryByText("Finish setting up")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("goes away for good on Dismiss", async () => {
    const { api } = show({
      "GET /api/setup": setup(),
      "GET /api/providers": ready,
      "PUT /api/setup": setup({ dismissed: true }),
    });
    await card();
    press("Dismiss");
    await waitFor(() => expect(screen.queryByText("Finish setting up")).toBeNull());
    expect(api.of("PUT", "/api/setup")).toMatchObject([
      { body: { dismissed: true }, contentType: "application/json" },
    ]);
  });

  it("stays when it could not be dismissed", async () => {
    show({ "GET /api/setup": setup(), "GET /api/providers": ready });
    await card();
    press("Dismiss");
    expect((await screen.findByRole("alert")).textContent).toContain("Unable to dismiss");
  });

  it("is on the first page only", async () => {
    const answers = { "GET /api/setup": setup(), "GET /api/providers": ready };
    const api = stubApi(answers);
    render(<App initialEntries={["/"]} />);
    expect(await card()).toBeTruthy();
    expect(screen.getByRole("heading", { name: "New chat" })).toBeTruthy();
    cleanup();
    api.calls.length = 0;
    render(<App initialEntries={["/new"]} />);
    await settle();
    expect(api.of("GET", "/api/setup")).toEqual([]);
  });

  it("opens only the step that is next", async () => {
    show({ "GET /api/setup": setup(), "GET /api/providers": ready });
    await card();
    const open = (title: string) => step(title).querySelector("details")?.open;
    expect(open("Connect a provider")).toBeUndefined();
    expect(open("Try a read-only task")).toBe(true);
    expect(open("Pair your phone")).toBe(false);
  });

  it("names what is optional and not there yet", async () => {
    show({ "GET /api/setup": setup(), "GET /api/providers": ready });
    const shown = within(await card());
    expect(shown.getByText("holt notifications")).toBeTruthy();
    expect(shown.queryByText("holt add latex")).toBeNull();
    expect(shown.getByRole("link", { name: "OSS Scout" }).getAttribute("href")).toBe("/picks");
  });
});

describe("connecting a provider", () => {
  it("gives the command, and is done once a check says so", async () => {
    const { onProvidersChanged } = show({
      "GET /api/setup": setup(),
      "GET /api/providers": signedOut,
      "POST /api/providers/claude/check": {
        provider: "claude",
        ok: true,
        state: "ready",
        detail: "Claude is signed in and ready.",
        duration_ms: 3,
      },
    });
    await card();
    expect(
      within(step("Connect a provider")).getByText("holt providers login claude"),
    ).toBeTruthy();
    press("Check Claude");
    expect(await screen.findByText("1 of 3")).toBeTruthy();
    expect(step("Connect a provider").dataset["done"]).toBe("true");
    expect(screen.queryByText("holt providers login claude")).toBeNull();
    expect(onProvidersChanged).toHaveBeenCalledOnce();
  });

  it("does not ask for a sign-in where nothing is installed", async () => {
    show({
      "GET /api/setup": setup(),
      "GET /api/providers": { providers: [provider("not_installed")] },
    });
    await card();
    expect(screen.getByText(/None of these can be used yet/)).toBeTruthy();
    expect(screen.queryByText(/holt providers login/)).toBeNull();
  });

  it("does not claim that none is signed in when it could not tell", async () => {
    show({ "GET /api/setup": setup(), "GET /api/providers": { providers: [provider("unknown")] } });
    await card();
    const first = within(step("Connect a provider"));
    expect(first.getByText(/could not tell whether a provider is signed in/)).toBeTruthy();
    expect(first.getByRole("button", { name: "Check Claude" })).toBeTruthy();
    expect(first.queryByText(/One is enough/)).toBeNull();
  });
});

describe("the read-only task", () => {
  const answers = () => ({
    "GET /api/setup": setup(),
    "GET /api/providers": ready,
    "POST /api/projects": () => Response.json({ project }, { status: 201 }),
    "GET /api/chat/models": {
      providers: [
        model("codex"),
        model("gemini", { unavailable: "Not signed in." }),
        model("claude"),
      ],
      last_choice: { provider: "codex", model: "default", effort: null },
    },
    "POST /api/sessions": () => Response.json({ session }, { status: 201 }),
    "PUT /api/setup": setup({ first_task_session_id: SESSION }),
  });

  it("clones the repository, starts a chat that only reads, and opens it", async () => {
    const { api, onStarted } = show(answers());
    await card();
    expect(screen.getByLabelText<HTMLInputElement>("Repository").value).toBe("sindresorhus/ky");
    press("Start read-only task");
    await waitFor(() =>
      expect(screen.getByTestId("path").textContent).toBe(`/work/${SESSION}/chat`),
    );
    expect(api.of("POST", "/api/projects")).toMatchObject([{ body: { repo: "sindresorhus/ky" } }]);
    const [started] = api.of("POST", "/api/sessions");
    // What the server accepts, not only what this page says.
    const body = startSessionRequestSchema.parse(started!.body);
    // Not Codex, although it was used last: it does not run in an own project.
    expect(body).toMatchObject({
      source: "general",
      provider: "claude",
      model: "default",
      effort: null,
      project_id: PROJECT,
      permission: "read",
      message: expect.stringContaining("Do not change anything."),
    });
    expect(api.of("PUT", "/api/setup")).toMatchObject([
      { body: { first_task_session_id: SESSION } },
    ]);
    expect(onStarted).toHaveBeenCalledOnce();
  });

  it("takes the address of another repository, and refuses what is none", async () => {
    const { api } = show(answers());
    await card();
    const field = screen.getByLabelText("Repository");
    fireEvent.change(field, { target: { value: "not a repository" } });
    press("Start read-only task");
    expect((await screen.findByRole("alert")).textContent).toContain("owner/name");
    expect(api.of("POST", "/api/projects")).toEqual([]);
    fireEvent.change(field, { target: { value: "https://github.com/org/small" } });
    press("Start read-only task");
    await waitFor(() =>
      expect(api.of("POST", "/api/projects")).toMatchObject([{ body: { repo: "org/small" } }]),
    );
  });

  it("asks for the same chat again after a failure, not for a second one", async () => {
    const { api } = show({
      ...answers(),
      "POST /api/sessions": () =>
        Response.json({ error: "The agent did not start." }, { status: 502 }),
    });
    await card();
    press("Start read-only task");
    expect((await screen.findByRole("alert")).textContent).toBe("The agent did not start.");
    press("Start read-only task");
    await waitFor(() => expect(api.of("POST", "/api/sessions")).toHaveLength(2));
    const [first, second] = api.of("POST", "/api/sessions").map(({ body }) => body);
    expect(second).toEqual(first);
    expect(screen.getByTestId("path").textContent).toBe("/");
  });

  it("starts nothing without a provider that can work there", async () => {
    const { api } = show({
      ...answers(),
      "GET /api/chat/models": { providers: [model("codex")], last_choice: null },
    });
    await card();
    press("Start read-only task");
    expect((await screen.findByRole("alert")).textContent).toContain("Connect one first");
    expect(api.of("POST", "/api/sessions")).toEqual([]);
  });

  it("leads back to the task that was started before", async () => {
    show({ ...answers(), "GET /api/setup": setup({ first_task_session_id: SESSION }) });
    await card();
    expect(
      screen.getByRole("link", { name: "Open the task you started" }).getAttribute("href"),
    ).toBe(`/work/${SESSION}/chat`);
  });
});

describe("pairing the phone", () => {
  it("makes a code only when asked and refreshes setup only when that code is redeemed", async () => {
    const { api } = show({
      "GET /api/setup": setup(),
      "GET /api/providers": ready,
      "GET /api/devices": {
        devices: [],
        public_origin: "https://box.example.com",
        tailscale_login: "owner@example.com",
        can_pair_browsers: true,
      },
      "GET /api/devices/pairing-codes/1": { id: 1, status: "pending" },
      "POST /api/devices/pairing-codes": () =>
        Response.json(
          {
            id: 1,
            code: "7K3M-Q9XD-4HTA",
            url: "https://box.example.com/pair",
            qr_url: "https://box.example.com/pair#code=7K3M-Q9XD-4HTA",
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            scope: "full",
          },
          { status: 201 },
        ),
    });
    await card();
    expect(api.of("POST", "/api/devices/pairing-codes")).toEqual([]);
    vi.useFakeTimers();
    press("Pair a phone");
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(api.of("POST", "/api/devices/pairing-codes")).toEqual([]);
    press("Show QR code");
    await act(() => vi.advanceTimersByTimeAsync(10));
    const code = within(step("Pair your phone")).getByRole("img", { name: /QR code/ });
    expect(code).toBeTruthy();
    expect(screen.getByText("7K3M-Q9XD-4HTA")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(api.of("GET", "/api/setup")).toHaveLength(1);
    expect(api.of("GET", "/api/devices")).toHaveLength(1);
    expect(screen.queryByText(/is paired\./)).toBeNull();
    api.answers["GET /api/devices/pairing-codes/1"] = {
      id: 1,
      status: "redeemed",
      device_label: "phone",
      session_id: 3,
    };
    api.answers["GET /api/setup"] = setup({ has_paired_second_device: true });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(api.of("GET", "/api/devices/pairing-codes/1")).toHaveLength(2);
    expect(api.of("GET", "/api/setup")).toHaveLength(2);
    expect(step("Pair your phone").getAttribute("data-done")).toBe("true");
    expect(screen.queryByText("7K3M-Q9XD-4HTA")).toBeNull();
  });
});
