/** What a phone needs of each page: nothing past the edge, targets a finger can hit, fields that
 * do not zoom, the main action above the keyboard, and a back gesture that closes what is open. */
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const ID = "holt-0123abcd";
const TIMESTAMP = new Date(Date.now() - 83_000).toISOString();
const CHOICE = { provider: "codex-chat", model: "astra", effort: "medium" } as const;
const KEYBOARD = { width: 360, height: 450 };

const SESSION = {
  id: ID,
  key: "a-long-owner-name/a-long-repository#1234",
  slug: "a-long-owner-name__a-long-repository__1234",
  repo: "a-long-owner-name/a-long-repository",
  title: null,
  mode: "draft",
  kind: "chat",
  ...CHOICE,
  permission: "read",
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
};

const MODELS = {
  last_choice: CHOICE,
  providers: [
    {
      provider: CHOICE.provider,
      label: "Codex",
      source: "config",
      default_model: CHOICE.model,
      default_effort: null,
      models: [
        {
          id: CHOICE.model,
          display_name: "GPT-6.3 Astra",
          supported_efforts: ["low", "medium", "high"],
        },
      ],
    },
  ],
};

const APPROVAL = {
  id: "apr_0123456789abcdef01234567",
  session_id: ID,
  source: "chat",
  tool: "Bash",
  summary: "pnpm test",
  command: "pnpm test",
  guard_warning: false,
  status: "pending",
  created_at: TIMESTAMP,
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  decided_at: null,
  decision_message: null,
};

async function mockChat(page: Page) {
  await page.route("**/api/chat/models", (route) => route.fulfill({ json: MODELS }));
  await page.route("**/api/sessions", (route) =>
    route.fulfill({ json: { sessions: [SESSION], providers: [], max_sessions: 3 } }),
  );
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({ json: { session: SESSION } }),
  );
  await page.route(`**/api/sessions/${ID}/changes*`, (route) =>
    route.fulfill({ json: { files: [] } }),
  );
  await page.routeWebSocket("**/ws/chat/*", (socket) => {
    const step = (id: string) => [
      { type: "tool_use", id, name: "Read", input_summary: '{"file_path":"/w/src/a.ts"}' },
      { type: "tool_result", id, ok: true, output_summary: "ok" },
    ];
    const events = [
      { type: "user_message", text: "Look into it" },
      ...step("one"),
      ...step("two"),
      {
        type: "assistant_text",
        text: `${"Some words to read. ".repeat(60)}\n\n\`${"x".repeat(200)}\``,
      },
      ...step("three"),
      {
        type: "permission_request",
        id: "ask",
        approval_id: APPROVAL.id,
        tool: "Bash",
        input_summary: "pnpm test",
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
        approvals: [APPROVAL],
        status: "waiting",
        queued_count: 1,
      }),
    );
  });
}

/** Everything one can press that is smaller than a finger, and every field that would zoom. */
function tooSmall(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wrong: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      "a[href], button, summary, select, input, textarea",
    )) {
      const { width, height } = (element.closest("label") ?? element).getBoundingClientRect();
      const style = getComputedStyle(element);
      if (width < 2 || style.visibility === "hidden") continue;
      const name = `${element.tagName} ${element.getAttribute("aria-label") ?? element.textContent}`;
      // A link among words is as tall as they are.
      if (
        style.display !== "inline" &&
        !element.matches(".chat-key") &&
        (width < 44 || height < 44)
      )
        wrong.push(`${name}: ${Math.round(width)}x${Math.round(height)}`);
      if (element.matches("input, select, textarea") && parseFloat(style.fontSize) < 16)
        wrong.push(`${name}: ${style.fontSize}`);
    }
    return wrong;
  });
}

async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
  expect(await tooSmall(page)).toEqual([]);
}

/** Android's back gesture and Escape ask a page to close what is open in the same way. The key
 * itself is kept from the page, so that only that request is left. */
async function goBack(page: Page) {
  await page.evaluate(() =>
    window.addEventListener("keydown", (event) => event.stopImmediatePropagation(), {
      capture: true,
      once: true,
    }),
  );
  await page.keyboard.press("Escape");
}

for (const width of [390, 360]) {
  test(`a chat fits ${width}px, with its title, its request and its controls whole`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 740 });
    await mockChat(page);
    await page.goto(`/work/${ID}/chat`);
    await expect(page.getByRole("button", { name: "Approve once" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("1 queued")).toBeVisible();
    await expectFits(page);
    const cut = await page
      .locator(".model-picker-trigger-text")
      .evaluateAll((texts) => texts.filter((text) => text.scrollWidth > text.clientWidth).length);
    expect(cut).toBe(0);
    const title = await page.getByRole("heading", { level: 1 }).boundingBox();
    expect(title!.width).toBeGreaterThan(width * 0.4);

    // With the keyboard open the bar gives its room to the conversation.
    const bar = page.getByRole("navigation", { name: "Primary" });
    await expect(bar).toBeVisible();
    await page.setViewportSize({ width, height: KEYBOARD.height });
    await expect(bar).toBeHidden();
    await expect(page.getByRole("button", { name: "Queue", exact: true })).toBeInViewport({
      ratio: 1,
    });
    await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });
}

test("the back gesture closes the sheets of a chat and leaves the chat open", async ({ page }) => {
  await mockChat(page);
  await page.goto("/picks");
  await page.getByRole("button", { name: /^Chats/ }).tap();
  await page.getByRole("group", { name: "Chats" }).getByRole("link").first().tap();
  await expect(page.getByRole("button", { name: "Approve once" })).toBeVisible();

  const open: [string | RegExp, () => Promise<void>, ReturnType<Page["locator"]>][] = [
    [
      "model",
      () => page.getByRole("button", { name: /^Choose model/ }).tap(),
      page.getByRole("listbox"),
    ],
    [
      "menu",
      () => page.getByRole("button", { name: "Session menu" }).tap(),
      page.getByRole("menu"),
    ],
    [
      "chats",
      () => page.getByRole("button", { name: /^Chats/ }).tap(),
      page.getByRole("group", { name: "Chats" }),
    ],
    [
      "more",
      () => page.getByRole("button", { name: "More" }).tap(),
      page.getByRole("group", { name: "More pages" }),
    ],
  ];
  for (const [name, tap, sheet] of open) {
    await tap();
    await expect(sheet, String(name)).toBeVisible();
    await expectFits(page);
    await goBack(page);
    await expect(sheet, String(name)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  }
});

test("a new chat is sent from above the keyboard at 360px", async ({ page }) => {
  await page.setViewportSize({ width: KEYBOARD.width, height: 740 });
  await mockChat(page);
  await page.goto("/new");
  const send = page.getByRole("button", { name: "Send" });
  await expect(page.getByRole("button", { name: "Choose model" })).toBeVisible();
  await expectFits(page);
  await page.setViewportSize(KEYBOARD);
  await page.getByRole("textbox", { name: "Message" }).fill("Plan a small balcony garden");
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeHidden();
});
