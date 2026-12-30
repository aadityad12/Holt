/** Scout on a wide screen while its window changes size: one live page, never loaded again. */
import { expect, test, type Locator, type Page } from "@playwright/test";

const ID = "holt-0123abcd";
const AT = "2026-12-20T08:00:00.000Z";
const CHOICE = { provider: "claude", model: "sonnet", effort: null };
const PROVIDERS = [
  {
    provider: "claude",
    label: "Claude",
    source: "config",
    default_model: "sonnet",
    default_effort: null,
    models: [{ id: "sonnet", display_name: "Sonnet 5.5", supported_efforts: ["low", "high"] }],
  },
];
const REPO = "a-long-organisation-name/widget-with-a-long-name-too";
const FILES = [1, 2, 3, 4, 5, 6].map((at) => `source-file-number-${at}.md`);
const TEXT = Array.from({ length: 120 }, (_, at) => `line ${at + 1}`).join("\n");
const WIDTHS = [900, 1024, 1200, 1440, 1920];
const SESSION = {
  id: ID,
  key: `${REPO}#42`,
  slug: null,
  repo: REPO,
  title: "Keep what has not changed since the last deploy in the browser and in every proxy",
  mode: "draft",
  kind: "chat",
  ...CHOICE,
  permission: "edit",
  status: "running",
  tmux_name: ID,
  started_at: AT,
  agent_started_at: AT,
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 1,
  work: [],
};

async function open(page: Page, path: string, layout: object = {}) {
  await page.addInitScript(
    (kept) => {
      window.localStorage.setItem("holt:scout:bench", JSON.stringify(kept));
    },
    { files: true, ...layout },
  );
  const answers: Record<string, unknown> = {
    "/api/chat/models": { last_choice: CHOICE, providers: PROVIDERS },
    "/api/sessions": { max_sessions: 4, providers: [], sessions: [SESSION] },
    [`/api/sessions/${ID}`]: { session: SESSION },
    [`/api/sessions/${ID}/changes`]: { files: [], scope: "everything", base: "HEAD" },
    [`/api/sessions/${ID}/files`]: { state: "ok", paths: FILES, cut: false },
  };
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api/sessions/${ID}/file`) {
      return route.fulfill({
        json: { state: "ok", version: "0".repeat(64), text: TEXT, read_only: null },
      });
    }
    const json = answers[url.pathname];
    return json === undefined ? route.fallback() : route.fulfill({ json });
  });
  await page.routeWebSocket("**/ws/chat/*", (route) => {
    route.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: [],
        status: "idle",
        queued_count: 0,
        model_state: { active: CHOICE, pending: null, providers: PROVIDERS },
        permission: { permission: "edit", next_turn: false },
      }),
    );
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(path);
}

/** Until what slides has come to rest. */
const settled = (page: Page) =>
  page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const moving = document.getAnimations().filter((one) => one instanceof CSSTransition);
    await Promise.all(moving.map((one) => one.finished.catch(() => undefined)));
  });

const resize = async (page: Page, width: number, height = 900) => {
  await page.setViewportSize({ width, height });
  await settled(page);
};

/** Controls that something covers or cuts off. What a box scrolls away can be reached. */
const outOfReach = (page: Page) =>
  page.evaluate(() => {
    const wrong: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth) wrong.push("The page scrolls");
    for (const element of document.querySelectorAll<HTMLElement>(
      "a[href], button, input:not([type=file]), textarea, [role=separator]",
    )) {
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      const { left, top, width, height } = element.getBoundingClientRect();
      const [x, y] = [left + width / 2, top + height / 2];
      let scrolled = false;
      for (let box = element.parentElement; box !== null; box = box.parentElement) {
        if (!/auto|scroll/.test(getComputedStyle(box).overflow)) continue;
        const edge = box.getBoundingClientRect();
        scrolled ||= x < edge.left || x > edge.right || y < edge.top || y > edge.bottom;
        // A tab that has scrolled under the button at the left.
        const pinned = box.querySelector(":scope > .code-tree-toggle");
        if (pinned !== null && pinned !== element) {
          scrolled ||= x < pinned.getBoundingClientRect().right;
        }
      }
      if (scrolled) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit !== null && (element.contains(hit) || element.closest("label")?.contains(hit))) {
        continue;
      }
      wrong.push(`${element.tagName} ${element.getAttribute("aria-label") ?? element.textContent}`);
    }
    return wrong;
  });

async function expectAtLeast(target: Locator, width: number, height: number) {
  const box = (await target.boundingBox())!;
  expect(box.width, `width of ${target}`).toBeGreaterThanOrEqual(width);
  expect(box.height, `height of ${target}`).toBeGreaterThanOrEqual(height);
}

for (const share of [0.2, 0.8]) {
  test(`every pane stays usable with the splitters at ${share}`, async ({ page }) => {
    await open(page, `/work/${ID}/chat`, { chatShare: share, codeShare: share });
    for (const name of FILES) await page.locator(".tree-row", { hasText: name }).click();
    await expect(page.locator(".cm-content")).toBeVisible();
    for (const [width, height] of [
      ...WIDTHS.map((width) => [width, 900] as const),
      [1200, 500] as const,
      [900, 500] as const,
    ]) {
      await test.step(`${width} by ${height}`, async () => {
        await resize(page, width, height);
        await expectAtLeast(page.locator(".chat-pane"), 300, 300);
        await expectAtLeast(page.locator(".chat-log"), 300, 110);
        await expectAtLeast(page.locator(".code-editor"), 240, 110);
        await expectAtLeast(page.locator(".file-tree"), 150, 110);
        await expectAtLeast(page.locator(".context-pane"), 300, 140);
        // The open file's tab is wholly in sight.
        await expect(page.locator('.code-pane .code-tab[data-active="true"]')).toBeInViewport({
          ratio: 0.99,
        });
        expect(await outOfReach(page)).toEqual([]);
      });
    }
  });
}

test("the changes can be read beside a wide chat, and a menu closes for a splitter", async ({
  page,
}) => {
  await open(page, `/work/${ID}/chat?changes`, { chatShare: 0.8 });
  await resize(page, 900);
  const toolbar = page.locator(".changes-toolbar");
  await expect(toolbar).toBeVisible();
  const { y, height } = (await toolbar.boundingBox())!;
  expect(height).toBeLessThan(64);
  for (const control of await toolbar.locator("select, button").all()) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(y);
    expect(box.y + box.height).toBeLessThanOrEqual(y + height);
  }

  await page.getByRole("button", { name: /^Choose model/ }).click();
  await expect(page.locator(".model-picker-popover")).toBeVisible();
  const line = (await page.getByRole("separator", { name: "Width of the chat" }).boundingBox())!;
  await page.mouse.move(line.x, 300);
  await page.mouse.down();
  await expect(page.locator(".model-picker-popover")).toHaveCount(0);
  await page.mouse.up();
});

test("a change of size keeps what is typed, the cursor and the panes", async ({ page }) => {
  await open(page, `/work/${ID}/chat`);
  await page.locator(".tree-row", { hasText: FILES[0]! }).click();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Half a thought");
  const panes = await page.locator(".chat-view, .cm-editor, .context-pane, .scout-rail").all();
  const before = await Promise.all(panes.map((pane) => pane.elementHandle()));
  for (const width of [...WIDTHS, ...WIDTHS.toReversed()]) await resize(page, width);
  await expect(message).toBeFocused();
  await expect(message).toHaveValue("Half a thought");
  for (const pane of before) expect(await pane!.evaluate((node) => node.isConnected)).toBe(true);

  // The line one types in is still there in a low window, and after the code was hidden.
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await resize(page, 1440, 500);
  await expect(page.locator(".cm-content")).toBeFocused();
  await expect(page.locator(".cm-activeLine")).toBeInViewport();
  const code = page.getByRole("button", { name: "Code", exact: true });
  await code.click();
  await code.click();
  await expect(page.locator(".cm-activeLine")).toHaveText("line 120");
  await expect(page.locator(".cm-activeLine")).toBeInViewport();
});

test("a splitter follows the pointer and the keys, and stops where a pane would be too small", async ({
  page,
}) => {
  await open(page, `/work/${ID}/chat`, { chatShare: 0.8 });
  await resize(page, 1024);
  const line = page.getByRole("separator", { name: "Width of the chat" });
  const x = async () => (await line.boundingBox())!.x;
  // From where it is, and not from the share that has no room here.
  const start = await x();
  await line.press("ArrowLeft");
  expect(start - (await x())).toBeCloseTo(0.03 * 928, 0);

  const from = await x();
  await page.getByRole("textbox", { name: "Message" }).focus();
  await page.mouse.move(from + 3, 300);
  await page.mouse.down();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeFocused();
  for (const by of [-20, -75, 10]) {
    await page.mouse.move(from + 3 + by, 300);
    expect(await x()).toBeCloseTo(from + by, 0);
  }
  await page.mouse.move(10, 300);
  await page.mouse.up();
  await expectAtLeast(page.locator(".chat-pane"), 300, 300);
  const kept = await page.evaluate(() => window.localStorage.getItem("holt:scout:bench"));
  expect((JSON.parse(kept!) as { chatShare: number }).chatShare).toBeCloseTo(304 / 928, 2);
});

test("on a chat in a small window the chats open over the page", async ({ page }) => {
  await open(page, `/work/${ID}/chat`);
  const chats = page.getByRole("searchbox", { name: "Find a chat" });
  const chat = page.locator(".chat-pane");
  await expect(chats).toBeVisible();
  await resize(page, 1024);
  await expect(chats).toBeHidden();
  const place = await chat.boundingBox();
  await page.getByRole("button", { name: "Show Scout sidebar" }).click();
  await settled(page);
  await expect(chats).toBeVisible();
  expect(await chat.boundingBox()).toEqual(place);
  await page.keyboard.press("Escape");
  await expect(chats).toBeHidden();

  await page.getByRole("button", { name: "Show Scout sidebar" }).click();
  await page.locator(".context-pane").click();
  await expect(chats).toBeHidden();

  // What was closed for want of room is back with the room, and typing in it is not cut short.
  await resize(page, 1440);
  await chats.fill("keep");
  await resize(page, 1100);
  await expect(chats).toBeFocused();
  await expect(chats).toHaveValue("keep");
});

test("the dashboard fits with its sidebar open and the choices shown", async ({ page }) => {
  await open(page, "/picks");
  await expect(page.getByRole("combobox", { name: "New chat" })).toBeVisible();
  for (const width of WIDTHS) {
    await resize(page, width);
    expect(await outOfReach(page), `at ${width}`).toEqual([]);
    await expectAtLeast(page.locator(".start-field input"), 180, 30);
  }
  await page.getByRole("combobox", { name: "New chat" }).click();
  const list = page.getByRole("listbox", { name: "Start from" });
  for (const width of WIDTHS) {
    await resize(page, width, 500);
    await expect(list).toBeInViewport({ ratio: 0.99 });
  }
});
