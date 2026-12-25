/**
 * The demo in a real Chromium: it starts from nothing, every page of the navigation loads
 * with content and no console error, a chat message gets its scripted answer through the
 * real event path, Publish says that nothing was sent, and a foreign Host or Origin is refused.
 */
import { expect, test, type Page } from "@playwright/test";
import { chatId } from "../src/screenshots.js";
import { startDemo, type RunningDemo } from "../src/demo.js";
import { buildDemoWeb } from "../src/web-build.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let demo: RunningDemo;
let webDir: string;

test.beforeAll(async () => {
  webDir = mkdtempSync(join(tmpdir(), "holt-demo-e2e-"));
  await buildDemoWeb(webDir);
  demo = await startDemo({ webDistDir: webDir, pace: { stepMs: 50, chunkMs: 5 } });
});

test.afterAll(async () => {
  await demo?.close();
  rmSync(webDir, { recursive: true, force: true });
});

/** Fails the test on any console error or failed page script. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

const PAGES: [string, string][] = [
  ["/", "New chat"],
  ["/inbox", "Vector tiles at scale"],
  ["/dashboard", "Working now"],
  ["/picks", "Tiles at the antimeridian render with a seam"],
  ["/picks/work", "ICS export drops the time zone"],
  ["/picks/sent", "@hollis-wren asked for changes."],
  ["/picks/merged", "Read the tile size from the style"],
  ["/picks/pull/lumenfield/tilecraft/401", "the hash alone is enough"],
  ["/work", "Keep hot tiles in the cache"],
  ["/usage", "Cost per day"],
  ["/usage/limits", "Is the plan worth it?"],
  ["/arena", "Structured JSONL request-log rollup CLI"],
  ["/applier", "Backend Engineer, Payments"],
  ["/history", "Pull request #82 opened"],
];

test("every page of the navigation shows its made-up data", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
  await expect(page.getByRole("note", { name: /Demo/ })).toBeVisible();
  for (const [path, text] of PAGES) {
    await page.goto(`${demo.origin}${path}`);
    await expect(page.getByText(text).first(), path).toBeVisible();
    await expect(page.getByRole("note", { name: /Demo/ })).toBeVisible();
  }
  await page.goto(`${demo.origin}/audit`);
  await expect(page.getByRole("heading", { name: "Audit log" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a message gets a scripted answer, and Publish sends nothing", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await page.goto(`${demo.origin}/work/${chatId(demo, "Spring planting plan")}/chat`);
  await page.getByRole("textbox", { name: "Message" }).fill("What about tomatoes?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("This is a demo answer").first()).toBeVisible();

  await page.goto(`${demo.origin}/work/${chatId(demo, "otterpoint/tidecal#84")}/chat`);
  await page.getByRole("button", { name: "Publish…" }).click();
  await page.getByRole("button", { name: "Review and publish" }).click();
  await expect(page.getByRole("region", { name: "Confirm publishing" })).toBeVisible();
  expect(errors).toEqual([]);
  // ownerctl's refusal is a 502, as a real one is; the browser logs that answer.
  const answer = page.waitForResponse((response) => response.url().endsWith("/api/publish"));
  await page.getByRole("button", { name: "Publish now" }).click();
  expect((await answer).status()).toBe(502);
  await expect(page.getByText("Demo: nothing was sent").first()).toBeVisible();
  expect(errors).toEqual([expect.stringContaining("502")]);
});

test("a chat shows a command it left running and Stop ends it", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await page.goto(`${demo.origin}/work/${chatId(demo, "Rebuild the regional tile pyramid")}/chat`);
  const strip = page.getByRole("region", { name: "Running commands" });
  await expect(strip).toBeVisible();
  await expect(
    strip.getByText("node ./scripts/build-tiles.mjs --max-zoom 14", { exact: true }),
  ).toBeVisible();
  await expect(strip.getByText("182 of 289")).toBeVisible();
  await strip.getByRole("button", { name: "Stop" }).click();
  await strip.getByRole("button", { name: "Stop command" }).click();
  await expect(strip).toBeHidden();
  await expect(page.getByText(/was stopped after/).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("another Host or Origin is refused", async ({ request }) => {
  const port = new URL(demo.origin).port;
  const wrongHost = await request.get(`http://localhost:${port}/api/status`);
  expect(wrongHost.status()).toBe(403);
  const foreign = await request.post(`${demo.origin}/api/inbox`, {
    headers: { origin: "http://evil.example", "content-type": "application/json" },
    data: { text: "from another page" },
  });
  expect(foreign.status()).toBe(403);
});

test("a pull request that waits leads from the home screen to a chat for the reply", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await page
    .getByRole("region", { name: "Needs you" })
    .getByRole("link", { name: "Serve tiles with a strong ETag" })
    .click();
  await page.getByRole("button", { name: "Draft a reply in a chat" }).click();
  await expect(page.getByRole("combobox", { name: "Project" })).toContainText("tilecraft");
  await expect(page.getByText("pull-request-401.txt")).toBeVisible();
  // It is the owner who sends it.
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(/draft a short reply/);
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("link", { name: "Pull request #401" }).click();
  await expect(page.getByText("Chats about it:")).toBeVisible();

  await page.getByRole("button", { name: "Needs no answer" }).click();
  await expect(page.getByText("The maintainer's turn")).toBeVisible();
  await expect(page.getByRole("button", { name: "Needs no answer" })).toHaveCount(0);
  expect(errors).toEqual([]);
});
