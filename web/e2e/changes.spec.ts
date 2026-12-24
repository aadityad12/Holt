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
      const button = page.getByRole("link", { name: "Changes (2)" });
      await expect(button).toBeVisible();
      expect(mock.requests).toEqual(["everything"]);
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\?changes=/);
      const chat = page.getByText("I updated the calculator.");
      if (width === 1280) await expect(chat).toBeVisible();
      else await expect(chat).toBeHidden();

      const file = page.locator("summary").filter({ hasText: PATH });
      await file.focus();
      await page.keyboard.press("Enter");
      const diff = page.getByRole("region", { name: "Diff", exact: true });
      await expect(diff).toBeVisible();
      await expect(diff.getByText(NEEDLE, { exact: false })).toBeVisible();
      await expect(diff.locator("img")).toHaveCount(0);
      await expect(diff.locator('[aria-label="Old line 9"]')).toBeVisible();
      await expect(diff.locator('[aria-label="New line 9"]')).toBeVisible();
      await expect(diff.locator(".hljs-keyword").first()).toBeVisible();

      const shots = process.env["HOLT_CHANGES_SCREENSHOTS"];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, `changes-${width}-${colorScheme}.png`) });
      }
      await page.getByRole("button", { name: "Whole file" }).click();
      const whole = page.getByRole("region", { name: "File contents" });
      await expect(whole.locator('[data-kind="add"] [aria-label="New line 9"]')).toBeVisible();
      await page.getByRole("checkbox", { name: "Read" }).check();
      await expect(file.getByText("Read", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Back to chat" }).click();
      await expect(page).toHaveURL(new RegExp(`${CHAT}$`));
      await expect(chat).toBeVisible();
      await page.reload();
      await page.getByRole("link", { name: "Changes (2)" }).click();
      await expect(file.getByText("Read", { exact: true })).toBeVisible();

      await file.click();
      await expect(diff).toBeVisible();
      mock.finish();
      await expect(diff.getByText("3", { exact: true })).toBeVisible();
      await expect(file.getByText("Read", { exact: true })).toHaveCount(0);
      await page.getByRole("combobox", { name: "Compare changes" }).selectOption("uncommitted");
      await expect(page.getByText("No changed files.")).toBeVisible();
      mock.removeClone();
      await page.getByRole("button", { name: "Refresh" }).click();
      await expect(page.getByRole("alert")).toHaveText("The clone is gone.");
      expect(violations).toEqual([]);
    });
  }
}
