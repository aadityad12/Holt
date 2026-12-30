import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const ID = "holt-0123abcd";
const TIMESTAMP = new Date(Date.now() - 83_000).toISOString();
const CHOICE = { provider: "claude-chat", model: "sonnet", effort: "high" } as const;
const MODELS = {
  last_choice: CHOICE,
  providers: [
    {
      provider: CHOICE.provider,
      label: "Claude Code",
      source: "config",
      default_model: CHOICE.model,
      default_effort: null,
      models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: ["low", "high"] }],
    },
  ],
};

async function mockChat(page: Page, failFirst = false) {
  const posted: Array<Record<string, unknown>> = [];
  let title = "Plan a small balcony garden";
  let message = "Plan a small balcony garden\nI get four hours of afternoon sun.";
  let started = false;
  const session = () => ({
    id: ID,
    key: null,
    slug: null,
    repo: null,
    title,
    mode: "draft",
    kind: "chat",
    ...CHOICE,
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
    viewers: 0,
  });
  await page.route("**/api/chat/models", (route) => route.fulfill({ json: MODELS }));
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posted.push(body);
      if (failFirst && posted.length === 1) {
        await route.fulfill({ status: 502, json: { error: "The chat runner is unavailable." } });
        return;
      }
      message = String(body["message"]);
      title = message.split("\n")[0]!.trim().slice(0, 120);
      started = true;
      await route.fulfill({ status: 201, json: { session: session() } });
      return;
    }
    await route.fulfill({
      json: { sessions: started ? [session()] : [], providers: [], max_sessions: 3 },
    });
  });
  await page.route(`**/api/sessions/${ID}`, async (route) => {
    if (route.request().method() === "PATCH") {
      title = String((route.request().postDataJSON() as { title: string }).title).trim();
    }
    await route.fulfill({ json: { session: session() } });
  });
  await page.route("**/api/history", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            id: 1,
            session_id: ID,
            key: null,
            repo: null,
            title,
            mode: "draft",
            provider: CHOICE.provider,
            started_at: TIMESTAMP,
            ended_at: TIMESTAMP,
            exit_code: 0,
            duration_seconds: 83,
            outcome_note: "Chat archived",
            transcript_available: true,
            created_at: TIMESTAMP,
          },
        ],
      },
    }),
  );
  await page.route("**/api/history/1/transcript", (route) =>
    route.fulfill({
      json: { transcript: `You\n${message}\n\nAssistant\nStart with parsley and chives.` },
    }),
  );
  await page.routeWebSocket("**/ws/chat/*", (socket) => {
    const events = [
      { type: "user_message", text: message },
      {
        type: "assistant_text",
        text: "Start with parsley and chives. Both grow well in partial sun.",
      },
    ];
    socket.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: events.map((event, index) => ({
          session_id: ID,
          seq: index + 1,
          ts: TIMESTAMP,
          type: event.type,
          event,
        })),
        status: "idle",
        queued_count: 0,
      }),
    );
  });
  return posted;
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("starts a general chat safely by keyboard at 390px and keeps the draft on failure", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const posted = await mockChat(page, true);
  const hostile = '<img src="/test-image" onerror="window.hostile = true">';
  const message = `  ${hostile}  \n<script>window.hostile = true</script>\n${"x".repeat(400)}`;
  await page.goto("/inbox");
  await page.getByRole("button", { name: /^Chat/ }).click();
  await page.getByRole("link", { name: "New chat" }).click();
  const input = page.getByRole("textbox", { name: "Message" });
  await expect(input).toBeFocused();
  await expect(page.getByRole("button", { name: "Choose model" })).toBeVisible();
  await input.fill(message);
  await page.getByRole("button", { name: "Send" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("The chat runner is unavailable.");
  await expect(input).toHaveValue(message);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  expect(posted).toHaveLength(2);
  expect(posted[0]).toEqual(posted[1]);
  expect(posted[0]).toMatchObject({ ...CHOICE, source: "general", message });
  await expect(page.getByRole("heading", { name: hostile })).toBeVisible();
  await expect(page.locator(".chat-bubble-user")).toHaveText(message.trim().replace(/\s+/g, " "));
  await expect(page.locator(".chat-page img[src='/test-image']")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.has(window, "hostile"))).toBe(false);
  await expect(page.getByRole("button", { name: "Briefing" })).toHaveCount(0);
  // The chat has the whole screen, and its header the way back.
  await expect(page.getByRole("navigation", { name: "Primary" })).toHaveCount(0);
  await page.getByRole("button", { name: "Session menu" }).click();
  await expect(page.getByRole("menuitem", { name: /Publish|Drop/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await page.getByRole("textbox", { name: "Title" }).fill(`Renamed ${hostile}`);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: `Renamed ${hostile}` })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "Back to work" }).click();
  await expect(page.getByRole("heading", { name: `Renamed ${hostile}` })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.goto("/history");
  await expect(page.getByRole("heading", { name: `Renamed ${hostile}` })).toBeVisible();
  await page.getByRole("button", { name: "View transcript" }).click();
  await expect(page.locator(".transcript")).toContainText(hostile);
  await expectNoHorizontalScroll(page);
});

if (process.env["HOLT_CHAT_SCREENSHOTS"]) {
  const directory = process.env["HOLT_CHAT_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures general chat at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await mockChat(page);
        mkdirSync(directory, { recursive: true });
        const shot = async (name: string) => {
          await expectNoHorizontalScroll(page);
          await page.screenshot({ path: join(directory, `${name}-${width}-${colorScheme}.png`) });
        };
        await page.goto("/new");
        await page
          .getByRole("textbox", { name: "Message" })
          .fill("Plan a small balcony garden\nI get four hours of afternoon sun.");
        await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
        await shot("new-chat");
        await page.getByRole("button", { name: "Send" }).click();
        await expect(page.getByText(/Start with parsley and chives/)).toBeVisible();
        await shot("running-chat");
        await page.getByRole("link", { name: "Back to work" }).click();
        await expect(
          page.getByRole("heading", { name: "Plan a small balcony garden" }),
        ).toBeVisible();
        await shot("work");
        await page.goto("/history");
        await page.getByRole("button", { name: "View transcript" }).click();
        await expect(page.locator(".transcript")).toContainText("Plan a small balcony garden");
        await shot("history");
      });
    }
  }
}

test("new chat fits two rows on a small phone and opens menus without moving the page", async ({
  page,
}) => {
  await mockChat(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/new");
  const permission = page.getByRole("button", { name: /Choose permission/ });
  await expect(permission).toBeVisible();
  const controls = page.locator(".new-chat-composer button:visible");
  const rows = await controls.evaluateAll((buttons) =>
    buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return { y: Math.round(rect.top + rect.height / 2), height: rect.height, right: rect.right };
    }),
  );
  expect(new Set(rows.map((row) => row.y)).size).toBe(2);
  expect(rows.every((row) => row.height >= 44 && row.right <= 320)).toBe(true);
  for (const width of [641, 800]) {
    await page.setViewportSize({ width, height: 600 });
    const before = await page.evaluate(() => window.scrollY);
    await permission.click();
    await expect(page.locator(".model-picker-popover")).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY)).toBe(before);
    await page.keyboard.press("Escape");
  }
});
