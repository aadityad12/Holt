/**
 * The demo in a real Chromium: it starts from nothing, every page of the navigation loads
 * with content and no console error, a chat message gets its scripted answer through the
 * real event path, Publish says that nothing was sent, and a foreign Host or Origin is refused.
 */
import { expect, test, type Page } from "@playwright/test";
import { chatId } from "../src/screenshots.js";
import { startDemo, type RunningDemo } from "../src/demo.js";
import { buildDemoWeb } from "../src/web-build.js";
import { expectFits } from "../../web/e2e/fits.js";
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
  ["/dashboard", "Under way"],
  ["/picks", "Tiles at the antimeridian render with a seam"],
  ["/picks", "ICS export drops the time zone"],
  ["/picks/new", "Repository"],
  ["/picks/sent", "@hollis-wren asked for changes."],
  ["/picks/merged", "Read the tile size from the style"],
  ["/picks/pull/lumenfield/tilecraft/401", "the hash alone is enough"],
  ["/work", "Keep hot tiles in the cache"],
  ["/usage", "Cost per day"],
  ["/usage/limits", "Is the plan worth it?"],
  ["/arena", "Crash-safe key-value store"],
  ["/applier", "Backend Engineer, Payments"],
  ["/history", "Pull request #82 opened"],
];

test("every page of the navigation shows its made-up data", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await expect(page.getByRole("navigation", { name: "Apps" })).toBeVisible();
  await expect(page.getByRole("note", { name: /Demo/ })).toBeVisible();
  for (const [path, text] of PAGES) {
    await page.goto(`${demo.origin}${path}`);
    // Arena's task filter can hold the same name, in an option that never counts as visible.
    await expect(page.getByText(text).filter({ visible: true }).first(), path).toBeVisible();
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

test("a pull request that waits leads from Scout to a chat for the reply", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(demo.signInUrl);
  await page.getByRole("link", { name: "Scout", exact: true }).click();
  await page.getByRole("link", { name: /^Pull requests/ }).click();
  await page.getByRole("link", { name: "Serve tiles with a strong ETag", exact: true }).click();
  await page.getByRole("button", { name: "Draft a reply" }).click();
  await expect(page.getByRole("combobox", { name: "Project" })).toContainText("tilecraft");
  await expect(page.getByText("pull-request-401.txt")).toBeVisible();
  // It is the owner who sends it.
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(/one short reply/);
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("link", { name: "Pull request #401" }).click();
  await expect(page.getByText("Goes on in Reply #401")).toBeVisible();

  await page.getByRole("button", { name: "Needs no answer" }).click();
  await expect(page.getByText("Waiting for the maintainer")).toBeVisible();
  await expect(page.getByRole("button", { name: "Needs no answer" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

/** The pages whose data only a server that has worked for a while can show. */
test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test("pull requests, a paused chat and its settings fit 360px", async ({ page }) => {
    await page.goto(demo.signInUrl);
    await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();

    await page.goto(`${demo.origin}/picks`);
    await expect(page.getByText("ICS export drops the time zone").first()).toBeVisible();
    await expectFits(page);

    await page.goto(`${demo.origin}/picks/replies`);
    await expect(page.getByText("Serve tiles with a strong ETag").first()).toBeVisible();
    await expectFits(page);

    await page.goto(`${demo.origin}/picks/sent`);
    await expect(page.getByRole("link", { name: "Serve tiles with a strong ETag" })).toBeVisible();
    await expectFits(page);
    // The page of a pull request closes to the list, as the back gesture does.
    await page.getByRole("link", { name: "Serve tiles with a strong ETag" }).tap();
    await expect(page.getByText("the hash alone is enough").first()).toBeVisible();
    await expectFits(page);
    await page.goBack();
    await expect(page).toHaveURL(/\/picks\/sent$/);

    await page.goto(`${demo.origin}/picks/pull/lumenfield/tilecraft/401`);
    await page.getByRole("button", { name: "Work on it" }).tap();
    // In the chat of the test before, which has sent such a file already.
    await expect(page.locator("form").getByText("pull-request-401.txt")).toBeVisible();
    await expectFits(page);

    await page.goto(`${demo.origin}/usage/limits`);
    await page.getByText("Work while you are away").tap();
    await expect(page.getByLabel("Pause below % left")).toBeVisible();
    await page.getByText("Last choices").tap();
    await page.getByText("Rules for these jobs").tap();
    await expect(page.getByLabel("Full at % used")).toBeVisible();
    await expectFits(page);

    await page.goto(`${demo.origin}/picks`);
    await page.getByRole("link", { name: /^Chats/ }).tap();
    await expect(page.getByRole("heading", { name: "Chats", exact: true })).toBeVisible();
    await expectFits(page);
    await page.getByRole("link", { name: /Move the release script to Node\s*,\s*Paused/ }).tap();
    await expect(page.getByRole("button", { name: "Continue" })).toBeInViewport({ ratio: 1 });
    await expectFits(page);
  });

  test("Applier's ways to add a role fit 360px", async ({ page }) => {
    await page.goto(demo.signInUrl);
    await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
    await page.goto(`${demo.origin}/applier`);
    await page.getByRole("button", { name: "Add role" }).tap();
    await expect(page.getByLabel("Links to the postings")).toBeVisible();
    await expectFits(page);
    await page.getByRole("button", { name: "Cancel" }).tap();
    await page.getByRole("button", { name: "More for the tracker" }).tap();
    await page.getByRole("menuitem", { name: "Save from LinkedIn or Handshake" }).tap();
    await expect(page.getByRole("link", { name: "Save to Holt" })).toBeVisible();
    await expectFits(page);
  });
});
