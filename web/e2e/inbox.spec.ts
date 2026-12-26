import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectFits } from "./fits.js";

const HOSTILE = '<img src="/test-image" onerror="window.hostile = true">';
const NOW = Date.now();
const id = (n: number): string => `inb_${String(n).padStart(24, "0")}`;

interface Item {
  id: string;
  status: "new" | "kept" | "done" | "archived";
  [key: string]: unknown;
}

function item(n: number, over: Record<string, unknown> = {}): Item {
  const at = new Date(NOW - n * 3_700_000).toISOString();
  return {
    id: id(n),
    text: "An idea",
    note: "",
    url: null,
    status: "new",
    summary_status: "ready",
    summary_title: null,
    summary_text: null,
    suggested_action: "chat",
    summary_error: null,
    chat_session_id: null,
    created_at: at,
    updated_at: at,
    archived_at: null,
    ...over,
  };
}

const FILLED = (): Item[] => [
  item(1, {
    text: "https://arxiv.example/abs/2612.01234",
    url: "https://arxiv.example/abs/2612.01234",
    note: "Could this help the usage page?",
    summary_title: "Paper link from arxiv.example",
    summary_text: "Only a link was shared, so its contents were not read.",
    suggested_action: "paper",
  }),
  item(2, {
    text: "Junior systems engineer at Brindle Comet. Applications close 15 January. Needs C++ and Linux.",
    summary_title: "Junior systems engineer at Brindle Comet",
    summary_text: "A junior role that asks for C++ and Linux. Applications close on 15 January.",
    suggested_action: "apply",
  }),
  item(3, {
    text: "Holt could show a small map of which chat changed which file",
    summary_title: "Map of files changed by each chat",
    summary_text: "A project idea: show which chat changed which file.",
    suggested_action: "idea",
  }),
  item(4, {
    text: "Try the code review skill on an old pull request and compare",
    summary_status: "failed",
    suggested_action: null,
    summary_error: "timeout",
  }),
];

async function mockInbox(page: Page, items: Item[] = []) {
  const patches: Array<Record<string, unknown>> = [];
  const counts = () => {
    const result = { new: 0, kept: 0, done: 0, archived: 0 };
    for (const entry of items) result[entry.status] += 1;
    return result;
  };
  await page.route("**/api/chat/models", (route) =>
    route.fulfill({
      json: {
        last_choice: { provider: "claude-chat", model: "sonnet", effort: "high" },
        providers: [
          {
            provider: "claude-chat",
            label: "Claude Code",
            source: "config",
            default_model: "sonnet",
            default_effort: null,
            models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: ["low", "high"] }],
          },
        ],
      },
    }),
  );
  await page.route("**/api/inbox", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { text: string; note?: string };
      const saved = item(items.length + 1, {
        text: body.text,
        note: body.note ?? "",
        summary_status: "unavailable",
        suggested_action: null,
        summary_error: "unavailable",
      });
      items.unshift(saved);
      await route.fulfill({ status: 201, json: { item: saved, counts: counts() } });
      return;
    }
    await route.fulfill({ json: { items, counts: counts(), summarizer_available: true } });
  });
  await page.route("**/api/inbox/*", async (route) => {
    const found = items.find((entry) => route.request().url().endsWith(entry.id))!;
    if (route.request().method() === "DELETE") {
      items.splice(items.indexOf(found), 1);
      await route.fulfill({ json: { deleted: true, counts: counts() } });
      return;
    }
    const patch = route.request().postDataJSON() as Record<string, unknown>;
    patches.push(patch);
    Object.assign(found, patch);
    await route.fulfill({ json: { item: found, counts: counts() } });
  });
  return { items, patches };
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("a share fills the box, and nothing is saved or sent until the owner taps", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { items, patches } = await mockInbox(page);
  const query = new URLSearchParams({ title: HOSTILE, text: "x".repeat(300), url: "javascript:1" });
  await page.goto(`/inbox?${query}`);
  const box = page.getByRole("textbox", { name: "Text or link" });
  await expect(box).toHaveValue(`${HOSTILE}\n${"x".repeat(300)}`);
  await expect(page).toHaveURL(/\/inbox$/);
  expect(items).toHaveLength(0);

  await page.getByRole("button", { name: "Save" }).click();
  await expect(box).toHaveValue("");
  await expect(page.getByRole("button", { name: HOSTILE })).toBeVisible();
  await page.getByRole("button", { name: HOSTILE }).click();
  await expectNoHorizontalScroll(page);
  await expect(page.locator("img[src='/test-image']")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.has(window, "hostile"))).toBe(false);

  let started = 0;
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      started += 1;
      await route.fulfill({ status: 502, json: { error: "The chat runner is unavailable." } });
      return;
    }
    await route.fulfill({ json: { sessions: [], providers: [], max_sessions: 3 } });
  });
  await page.getByRole("button", { name: "Start chat" }).click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(/onerror/);
  expect(started).toBe(0);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("alert")).toHaveText("The chat runner is unavailable.");
  // The chat did not start, so the item is still waiting.
  expect(patches).toEqual([]);
});

test("fits 360px, and an item is saved from above the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockInbox(page, [item(1, { summary_title: "A page", note: "Read it" })]);
  await page.goto("/inbox");
  await page.getByRole("button", { name: "A page" }).click();
  await expectFits(page);
  await page.setViewportSize({ width: 360, height: 450 });
  await page.getByRole("textbox", { name: "Text or link" }).fill("An idea");
  await expect(page.getByRole("button", { name: "Save" })).toBeInViewport({ ratio: 1 });
});

test("finds a kept note on a phone without losing the capture draft", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockInbox(page, [item(1, { status: "kept", note: "Reading list" })]);
  await page.goto("/inbox");
  const draft = page.getByRole("textbox", { name: "Text or link" });
  await draft.fill("Later");
  await page.getByRole("button", { name: "Search Inbox" }).click();
  await page.getByRole("searchbox", { name: /Search Inbox/ }).fill("reading");
  await page.getByRole("tab", { name: "Kept 1" }).click();
  await expect(page.getByRole("button", { name: "An idea" })).toBeVisible();
  await expectFits(page);
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(draft).toHaveValue("Later");
});

test("shows a summary while the row is closed, as plain text", async ({ page }) => {
  await mockInbox(page, [item(1, { summary_title: "A page", summary_text: HOSTILE })]);
  await page.goto("/inbox");
  await expect(page.getByRole("button", { name: "A page" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(page.getByText(HOSTILE)).toBeVisible();
  await expect(page.locator("img[src='/test-image']")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.has(window, "hostile"))).toBe(false);
});

test("keeps, finishes, brings back and deletes items", async ({ page }) => {
  const { items } = await mockInbox(page, [item(1, { text: "Try the tide clock" })]);
  await page.goto("/inbox");
  const row = page.getByRole("button", { name: "Try the tide clock" });
  // Done needs no opening first.
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText("Inbox is empty.")).toBeVisible();
  await page.getByRole("tab", { name: "Done" }).click();
  await page.getByRole("button", { name: "Back to Inbox" }).click();
  await expect(page.getByText("No done items.")).toBeVisible();
  await page.getByRole("tab", { name: "Inbox" }).click();
  await row.click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  expect(items).toHaveLength(1);
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect(page.getByText("Inbox is empty.")).toBeVisible();
  expect(items).toHaveLength(0);
});

if (process.env["HOLT_INBOX_SCREENSHOTS"]) {
  const directory = process.env["HOLT_INBOX_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures the Inbox at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        mkdirSync(directory, { recursive: true });
        const shot = async (name: string) => {
          await expectNoHorizontalScroll(page);
          await page.screenshot({ path: join(directory, `${name}-${width}-${colorScheme}.png`) });
        };
        await mockInbox(page, FILLED());
        await page.goto("/inbox");
        await expect(page.getByText("Summary failed")).toBeVisible();
        await shot("list");
        await page.getByRole("button", { name: "Paper link from arxiv.example" }).click();
        await page.getByRole("button", { name: /code review skill/ }).click();
        await shot("open");
        await page.getByRole("tab", { name: "Archived" }).click();
        await shot("empty");
      });
    }
  }
}
