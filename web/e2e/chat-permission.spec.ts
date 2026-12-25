import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const ID = "holt-0123abcd";
const TIMESTAMP = new Date(Date.now() - 83_000).toISOString();
const PROJECT = {
  id: "project-0123abcd",
  name: "upstream",
  repo: "org/upstream",
  dir: "/srv/agent/oss-contrib/org__upstream",
  created_at: TIMESTAMP,
  chat_mode: "draft",
  default_permission: "read",
};
const CHOICE = { provider: "codex", model: "gpt-sol", effort: "xhigh" } as const;
const APPROVAL = {
  id: `apr_${"a".repeat(24)}`,
  session_id: ID,
  source: "chat",
  tool: "Bash",
  summary: '{"command":"npm ci"}',
  command: "npm ci",
  guard_warning: false,
  full_runs: true,
  status: "pending",
  decision_message: null,
  created_at: TIMESTAMP,
  expires_at: new Date(Date.now() + 1_500_000).toISOString(),
  decided_at: null,
};
const PROVIDERS = [
  {
    provider: "codex",
    label: "Codex",
    source: "config",
    default_model: "gpt-sol",
    default_effort: null,
    models: [
      { id: "gpt-sol", display_name: "GPT-5.6 Sol", supported_efforts: ["low", "high", "xhigh"] },
    ],
  },
];

/** A server that holds one chat and its level, and tells the open chat of a change. */
async function mockChat(
  page: Page,
  options: { mode?: string; status?: string; approval?: object } = {},
) {
  const { mode = "draft", status = "working", approval } = options;
  const sent: { started?: Record<string, unknown>; levels: string[]; answers: unknown[] } = {
    levels: [],
    answers: [],
  };
  let permission = "edit";
  let socket: WebSocketRoute | undefined;
  const session = () => ({
    id: ID,
    key: null,
    slug: null,
    repo: null,
    title: "Tidy the tests",
    mode,
    kind: "chat",
    ...CHOICE,
    permission,
    status: "running",
    tmux_name: ID,
    started_at: TIMESTAMP,
    agent_started_at: TIMESTAMP,
    ended_at: null,
    exit_code: null,
    end_reason: null,
    started_by: "owner",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 1,
  });
  const say = (message: object) => socket?.send(JSON.stringify(message));
  await page.route("**/api/chat/models", (route) =>
    route.fulfill({ json: { last_choice: CHOICE, providers: PROVIDERS } }),
  );
  await page.route("**/api/projects", (route) => route.fulfill({ json: { projects: [PROJECT] } }));
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      sent.started = route.request().postDataJSON() as Record<string, unknown>;
      permission = String(sent.started["permission"]);
      await route.fulfill({ status: 201, json: { session: session() } });
      return;
    }
    await route.fulfill({ json: { sessions: [], providers: [], max_sessions: 3 } });
  });
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({ json: { session: session() } }),
  );
  await page.route(`**/api/sessions/${ID}/permission`, async (route) => {
    expect(route.request().method()).toBe("PUT");
    permission = String((route.request().postDataJSON() as { permission: string }).permission);
    sent.levels.push(permission);
    // Codex changes its sandbox only between turns.
    const state = { permission, next_turn: permission === "read" };
    await route.fulfill({ json: state });
    say({ type: "permission", state });
  });
  await page.route("**/api/approvals/*", async (route) => {
    sent.answers.push(route.request().postDataJSON());
    permission = "full";
    say({ type: "permission", state: { permission, next_turn: false } });
    await route.fulfill({ json: { approval: { ...approval, status: "approved" } } });
  });
  await page.routeWebSocket("**/ws/chat/*", (route) => {
    socket = route;
    const events = [
      { type: "user_message", text: "Tidy the tests in this folder." },
      {
        type: "assistant_text",
        text: "I found two tests that check the same thing. I will join them and run the suite.",
      },
      ...(approval === undefined
        ? []
        : [
            {
              type: "permission_request",
              id: "req-1",
              tool: "Bash",
              input_summary: APPROVAL.summary,
              approval_id: APPROVAL.id,
            },
          ]),
    ];
    say({
      type: "replay",
      session_id: ID,
      events: events.map((event, index) => ({
        session_id: ID,
        seq: index + 1,
        ts: TIMESTAMP,
        type: event.type,
        event,
      })),
      status,
      queued_count: 0,
      model_state: { active: CHOICE, pending: null, providers: PROVIDERS },
      ...(approval === undefined ? {} : { approvals: [approval] }),
      permission: { permission, next_turn: false },
    });
  });
  return { sent, say };
}

const control = (page: Page) => page.getByRole("button", { name: "Choose permission" });

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("chooses and switches a chat's permission by keyboard at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sent, say } = await mockChat(page);
  await page.goto("/new");
  await expect(control(page)).toHaveAccessibleName("Choose permission: Full access");

  // Somebody else's repository starts at Read only, and says why.
  await page.getByRole("combobox", { name: "Project" }).selectOption(PROJECT.id);
  await expect(control(page)).toHaveAccessibleName("Choose permission: Read only");
  await expect(page.getByText(/is not known to be your own repository/)).toBeVisible();
  await page.getByRole("textbox", { name: "Message" }).fill("Tidy the tests in this folder.");

  await control(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: /^Read only/ })).toBeFocused();
  await expectNoHorizontalScroll(page);
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("option", { name: /^Full access/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(control(page)).toBeFocused();
  await expect(control(page)).toHaveText("Full access");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  expect(sent.started).toMatchObject({ permission: "full", project_id: PROJECT.id });

  // The same control in the running chat, in the middle of a turn, with every control in sight.
  await expect(control(page)).toHaveAccessibleName("Choose permission: Full access");
  for (const name of ["Choose model", "Choose effort", "Choose permission", "Stop", "Queue"]) {
    await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  }
  const label = control(page).locator(".model-picker-trigger-text");
  expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expectNoHorizontalScroll(page);
  await control(page).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(control(page)).toHaveAccessibleName("Choose permission: Can edit");
  await expect(page.getByTestId("permission-pending-note")).toHaveCount(0);
  await control(page).click();
  await page.getByRole("option", { name: /^Read only/ }).click();
  await expect(page.getByTestId("permission-pending-note")).toContainText(
    "Read only starts with the next reply. Codex cannot change it during this one",
  );
  say({ type: "permission", state: { permission: "read", next_turn: false } });
  await expect(page.getByTestId("permission-pending-note")).toHaveCount(0);
  expect(sent.levels).toEqual(["edit", "read"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});

test("one tap allows a request and stops the questions at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sent } = await mockChat(page, { status: "waiting", approval: APPROVAL });
  await page.goto(`/work/${ID}/chat`);
  await expect(control(page)).toHaveAccessibleName("Choose permission: Can edit");
  const stop = page.getByRole("button", { name: "Allow and stop asking" });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  await stop.click();
  await expect(control(page)).toHaveAccessibleName("Choose permission: Full access");
  await expect(stop).toHaveCount(0);
  await expect(page.getByText("Approved")).toBeVisible();
  expect(sent.answers).toEqual([{ decision: "approve", sessionId: ID, stop_asking: true }]);
});

test("says why an own project has no Full access", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { sent } = await mockChat(page, { mode: "own" });
  await page.goto(`/work/${ID}/chat`);
  await control(page).click();
  const full = page.getByRole("option", { name: /^Full access/ });
  await expect(full).toContainText("you write the code in this project");
  await expect(full).toHaveAttribute("aria-disabled", "true");
  await full.click({ force: true });
  expect(sent.levels).toEqual([]);
});

if (process.env["HOLT_CHAT_SCREENSHOTS"]) {
  const directory = process.env["HOLT_CHAT_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures the permission control at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await mockChat(page);
        mkdirSync(directory, { recursive: true });
        const shot = async (name: string) => {
          await expectNoHorizontalScroll(page);
          await page.screenshot({ path: join(directory, `${name}-${width}-${colorScheme}.png`) });
        };
        await page.goto("/new");
        await page.getByRole("textbox", { name: "Message" }).fill("Tidy the tests in this folder.");
        await page.getByRole("combobox", { name: "Project" }).selectOption(PROJECT.id);
        await shot("new-chat");
        await control(page).click();
        await shot("new-chat-open");
        await page.getByRole("option", { name: /^Full access/ }).click();
        await page.getByRole("button", { name: "Send" }).click();
        await expect(page.getByText(/two tests that check the same thing/)).toBeVisible();
        await shot("running-chat-full");
        await control(page).click();
        await shot("running-chat-open");
        await page.getByRole("option", { name: /^Read only/ }).click();
        await expect(page.getByTestId("permission-pending-note")).toBeVisible();
        await shot("running-chat-next-reply");
      });

      test(`captures the approval card at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await mockChat(page, { status: "waiting", approval: APPROVAL });
        await page.goto(`/work/${ID}/chat`);
        await expect(page.getByRole("button", { name: "Allow and stop asking" })).toBeVisible();
        await expectNoHorizontalScroll(page);
        mkdirSync(directory, { recursive: true });
        await page.screenshot({
          path: join(directory, `approval-card-${width}-${colorScheme}.png`),
        });
      });
    }
  }
}
