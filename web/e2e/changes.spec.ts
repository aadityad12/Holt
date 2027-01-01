import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const ID = "holt-0123abcd";
const FILE = "a".repeat(64);
const AT = "2026-12-16T08:00:00.000Z";
const PATH = "src/calculator.ts";
const NEEDLE = '<img src=x onerror="window.changesExecuted=true">';
const CHAT = `/work/${ID}/chat`;

async function fixture(page: Page) {
  let socket: WebSocketRoute | undefined;
  let revision = 0;
  let gone = false;
  const requests: string[] = [];
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({
      json: {
        session: {
          id: ID,
          key: null,
          slug: null,
          repo: null,
          title: "Calculator tests",
          project: { id: "project-01234567", name: "Calculator", repo: "example/calculator" },
          separate_copy: true,
          mode: "draft",
          kind: "chat",
          provider: "claude",
          model: "sonnet",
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
          viewers: 0,
        },
      },
    }),
  );
  await page.routeWebSocket("**/ws/chat/*", (route) => {
    socket = route;
    route.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: [
          {
            session_id: ID,
            seq: 1,
            ts: AT,
            type: "assistant_text",
            event: { type: "assistant_text", text: "I updated the calculator." },
          },
        ],
        status: "working",
        queued_count: 0,
      }),
    );
  });
  await page.route(`**/api/sessions/${ID}/changes?*`, async (route) => {
    const { searchParams } = new URL(route.request().url());
    const scope = searchParams.get("scope");
    const view = searchParams.get("view");
    requests.push(view ?? scope ?? "");
    if (gone) {
      await route.fulfill({ status: 404, json: { error: "The clone is gone." } });
      return;
    }
    const version = (revision === 0 ? "b" : "c").repeat(64);
    const line = `export const total = ${revision + 2}; // ${NEEDLE}`;
    if (view !== null) {
      await route.fulfill({
        json: {
          state: "ok",
          version,
          patch: `@@ -8,3 +8,3 @@\n // Total items\n-export const total = 1;\n+${line}\n // End\n`,
          text:
            view === "whole"
              ? `// Calculator\n\n\n\n\n\n\n// Total items\n${line}\n// End\n`
              : null,
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        state: "ok",
        files:
          scope === "uncommitted"
            ? []
            : [
                {
                  id: FILE,
                  version,
                  path: PATH,
                  old_path: null,
                  status: "M",
                  added: 1,
                  removed: 1,
                  binary: false,
                  link: false,
                  submodule: false,
                },
                {
                  id: "d".repeat(64),
                  version,
                  path: "assets/small-icon.png",
                  old_path: null,
                  status: "A",
                  added: 0,
                  removed: 0,
                  binary: true,
                  link: false,
                  submodule: false,
                },
              ],
      },
    });
  });
  return {
    requests,
    finish() {
      revision++;
      socket?.send(
        JSON.stringify({
          type: "event",
          event: {
            session_id: ID,
            seq: 2,
            ts: AT,
            type: "result",
            event: { type: "result", duration: 100, turns: 1 },
          },
        }),
      );
    },
    removeClone() {
      gone = true;
    },
  };
}

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`reads changes at ${width}px in ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      const violations: string[] = [];
      page.on("console", (entry) => {
        if (/content security policy/i.test(entry.text())) violations.push(entry.text());
      });
      const mock = await fixture(page);
      await page.goto(CHAT);
      const button = page.getByRole("link", { name: "Changes", exact: true });
      await expect(button).toBeVisible();
      expect(mock.requests).toEqual([]);
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\?changes=/);
      await expect(page.locator(".changes-summary")).toContainText("2 files");
      expect(mock.requests[0]).toBe("everything");
      const chat = page.getByText("I updated the calculator.");
      if (width === 1280) await expect(chat).toBeVisible();
      else await expect(chat).toBeHidden();

      const file = page.locator("summary").filter({ hasText: PATH });
      // Two files are few enough to open straight away. The keyboard still closes and opens one.
      const first = page.locator(".changes-file").filter({ hasText: PATH });
      const diff = first.getByRole("region", { name: "Diff", exact: true });
      await expect(diff).toBeVisible();
      await file.focus();
      await page.keyboard.press("Enter");
      await expect(diff).toBeHidden();
      await page.keyboard.press("Enter");
      await expect(diff).toBeVisible();
      await expect(diff.getByText(NEEDLE, { exact: false })).toBeVisible();
      await expect(diff.locator("img")).toHaveCount(0);
      await expect(diff.locator('[aria-label="Old line 9"]')).toBeVisible();
      // A phone has room for one number on each line: the new one where there is one.
      await expect(diff.locator('[aria-label="Old line 8"]')).toBeVisible({
        visible: width === 1280,
      });
      await expect(diff.locator('[aria-label="New line 8"]')).toBeVisible();
      await expect(diff.locator('[aria-label="New line 9"]')).toBeVisible();
      await expect(diff.locator(".hljs-keyword").first()).toBeVisible();

      const shots = process.env["HOLT_CHANGES_SCREENSHOTS"];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `changes-${width}-${colorScheme}.png`) });
      }
      await first.getByRole("button", { name: "Whole file" }).click();
      const whole = first.getByRole("region", { name: "File contents" });
      await expect(whole.locator('[data-kind="add"] [aria-label="New line 9"]')).toBeVisible();
      await first.getByRole("checkbox", { name: "Read" }).check();
      await expect(file.getByText("Read", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Back to chat" }).click();
      await expect(page).toHaveURL(new RegExp(`${CHAT}$`));
      await expect(chat).toBeVisible();
      await page.reload();
      await page.getByRole("link", { name: "Changes", exact: true }).click();
      await expect(file.getByText("Read", { exact: true })).toBeVisible();

      await expect(diff).toBeVisible();
      mock.finish();
      await expect(diff.getByText("3", { exact: true })).toBeVisible();
      await expect(file.getByText("Read", { exact: true })).toHaveCount(0);
      await more(page, "Only what is not committed yet");
      await expect(page.getByText("No changed files.")).toBeVisible();
      mock.removeClone();
      await more(page, "Refresh");
      await expect(page.getByRole("alert")).toHaveText("The clone is gone.");
      expect(violations).toEqual([]);
    });
  }
}

/** Presses one of those that the toolbar keeps in its menu. */
async function more(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "More for these changes" }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

const CPP = [
  "/**",
  " * @brief Total weight of a route.",
  " *",
  " * @param legs  Legs in travel order.",
  " * @return      Sum of the weights, or zero.",
  " */",
  "double total(const std::vector<Leg>& legs) {",
  "  return std::accumulate(legs.begin(), legs.end(), 0.0,",
  "                         [](double sum, const Leg& leg) { return sum + leg.weight; });",
  "}",
];
const PYTHON = [
  "def total(legs: list[Leg]) -> float:",
  '    """Total weight of a route.',
  "",
  "    Args:",
  "        legs: Legs in travel order.",
  "",
  "    Returns:",
  "        The sum of the weights, or zero.",
  '    """',
  "    return sum(leg.weight for leg in legs)",
];

function change(path: string, added: number) {
  return {
    id: [...path]
      .map((character) => character.charCodeAt(0).toString(16))
      .join("")
      .padEnd(64, "0")
      .slice(-64),
    version: "b".repeat(64),
    path,
    old_path: null,
    status: "A",
    added,
    removed: 0,
    binary: false,
    link: false,
    submodule: false,
  };
}

const added = (lines: string[]) =>
  `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`;

/** Serves made-up files. Returns what was asked for and the most requests in flight at once. */
async function files(page: Page, sources: Record<string, string[]>, delay = 0) {
  await fixture(page);
  const list = Object.entries(sources).map(([path, lines]) => change(path, lines.length));
  const seen = { asked: [] as string[], most: 0 };
  let running = 0;
  await page.route(`**/api/sessions/${ID}/changes?*`, async (route) => {
    const { searchParams } = new URL(route.request().url());
    const id = searchParams.get("file");
    if (id === null) {
      await route.fulfill({ json: { state: "ok", files: list } });
      return;
    }
    const { path, version } = list.find((file) => file.id === id)!;
    seen.asked.push(path);
    seen.most = Math.max(seen.most, ++running);
    await new Promise((resolve) => setTimeout(resolve, delay));
    running--;
    const text = `${sources[path]!.join("\n")}\n`;
    await route.fulfill({
      json: {
        state: "ok",
        version,
        patch: added(sources[path]!),
        text: searchParams.get("view") === "whole" ? text : null,
      },
    });
  });
  return seen;
}

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`colours comments that span lines at ${width}px in ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await files(page, { "src/route.cpp": CPP, "tools/route.py": PYTHON });
      await page.goto(`${CHAT}?changes=`);
      const code = page.locator(".changes-code code");
      await expect(code.filter({ hasText: "@param" }).locator(".hljs-comment")).toBeVisible();
      await expect(
        code.filter({ hasText: "legs: Legs in travel" }).locator(".hljs-string"),
      ).toBeVisible();
      await expect(page.getByText("2 files · +20 −0 · 0 read")).toBeVisible();

      const shots = process.env["HOLT_CHANGES_SCREENSHOTS"];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `reading-${width}-${colorScheme}.png`) });
      }
    });
  }
}

test("reads many files with little clicking and few requests at once", async ({ page }) => {
  const sources = Object.fromEntries(
    Array.from({ length: 30 }, (_, index) => [
      `src/file${String(index).padStart(2, "0")}.ts`,
      Array.from({ length: 60 }, (_, line) => `export const value${line} = ${line};`),
    ]),
  );
  const seen = await files(page, sources, 100);
  await page.goto(`${CHAT}?changes=`);
  const summaries = page.locator(".changes-file-row");
  const open = page.locator(".changes-file > details[open]");
  await expect(summaries).toHaveCount(30);
  await expect(open).toHaveCount(0);
  expect(seen.asked).toEqual([]);

  await more(page, "Expand all");
  await expect(open).toHaveCount(30);
  await expect(page.getByRole("region", { name: "Diff" }).first()).toBeVisible();
  await page.waitForTimeout(800);
  expect(seen.most).toBeLessThanOrEqual(2);
  expect(seen.asked.length).toBeLessThan(10);

  // The name of the file being read stays at the top.
  const scroller = page.locator(".changes-scroll");
  await scroller.evaluate((element) => (element.scrollTop = 500));
  const top = () => scroller.evaluate((element) => element.getBoundingClientRect().top);
  const offset = async (index: number) =>
    Math.abs((await summaries.nth(index).boundingBox())!.y - (await top()));
  expect(await offset(0)).toBeLessThan(2);

  await page.keyboard.press("j");
  await expect(summaries.nth(1)).toBeFocused();
  expect(await offset(1)).toBeLessThan(2);
  await page.keyboard.press("j");
  await expect(summaries.nth(2)).toBeFocused();
  await page.keyboard.press("k");
  await expect(summaries.nth(1)).toBeFocused();
  await page.getByRole("button", { name: "Next file" }).click();
  await expect(summaries.nth(2)).toBeFocused();

  const composer = page.getByRole("textbox").first();
  await composer.click();
  await page.keyboard.type("jk");
  await expect(composer).toHaveValue("jk");
  await expect(composer).toBeFocused();
  expect(await offset(2)).toBeLessThan(2);

  // Refreshing keeps the place and the open files.
  const before = await scroller.evaluate((element) => element.scrollTop);
  await more(page, "Refresh");
  await expect(scroller).toHaveAttribute("aria-busy", "false");
  await expect(open).toHaveCount(30);
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);

  await more(page, "Collapse all");
  await expect(open).toHaveCount(0);
  await page.getByRole("button", { name: "Next file" }).click();
  await expect(open).toHaveCount(1);
  await expect(page.getByText("30 files · +1800 −0 · 0 read")).toBeVisible();
});

test("opening the panel does not take the focus back from a file", async ({ page }) => {
  await fixture(page);
  await page.goto(CHAT);
  const button = page.getByRole("link", { name: "Changes", exact: true });
  await expect(button).toBeVisible();
  // Moves on as soon as the panel is in the page, before anything the panel left for later.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const file = document.querySelector<HTMLElement>(".changes-file-row");
      if (file === null) return;
      observer.disconnect();
      file.focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await button.focus();
  await page.keyboard.press("Enter");
  const file = page.locator("summary").filter({ hasText: PATH });
  await expect(file).toBeVisible();
  await page.waitForTimeout(300);
  await expect(file).toBeFocused();
});
