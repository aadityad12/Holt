import { expect, test, type Locator, type Page } from "@playwright/test";

const demoUrl = new URL("../../docs/site/demo.html", import.meta.url).href;
const editorSelector = ".cm-content[contenteditable=true]";
const initialChecks = /^2 checks failed$/;
const passedChecks = /^5 checks passed$/;

function liveStatus(page: Page, text: RegExp) {
  return page
    .locator(':is([role="status"], [aria-live="polite"], [aria-live="assertive"]):visible')
    .filter({ hasText: text });
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(0);
}

async function readMap(editor: Locator) {
  await expect(editor).toBeVisible();
  await expect(editor).toContainText(/"defaultZoom"\s*:\s*14/);
  const text = (await editor.locator(".cm-line").allTextContents()).join("\n");
  expect(JSON.parse(text)).toMatchObject({ minZoom: 1, maxZoom: 20, defaultZoom: 14 });
  return text;
}

async function fixMinZoom(editor: Locator, source: string) {
  const fixed = source.replace(/("minZoom"\s*:\s*)1\b/, "$10");
  await editor.fill(fixed);
  await expect(editor).toContainText(/"minZoom"\s*:\s*0/);
}

for (const width of [1280, 390]) {
  test.describe(`offline Scout demo at ${width}px`, () => {
    const phone = width === 390;
    test.use({ viewport: { width, height: 800 }, offline: true, hasTouch: phone, isMobile: phone });

    test("edits map settings in the Scout editor", async ({ page }) => {
      const externalRequests: string[] = [];
      const errors: string[] = [];
      page.on("request", (request) => {
        if (/^(?:https?|wss?):/.test(request.url())) externalRequests.push(request.url());
      });
      page.on("websocket", (socket) => externalRequests.push(socket.url()));
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });

      await page.goto(demoUrl);
      await expect(page).toHaveURL(demoUrl);
      await expectNoHorizontalOverflow(page);

      const editor = page.locator(editorSelector);
      const code = page.locator(".scout-bar-item").filter({ hasText: /^Code/ });
      const issue = page.locator(".scout-bar-item").filter({ hasText: /^Issue\b/ });
      if (phone) {
        await expect(issue).toHaveAttribute("aria-pressed", "true");
        await expect(editor).toBeHidden();
      }
      await page.getByRole("button", { name: "src/zoom.ts", exact: true }).click();
      await expect(page.locator(".cm-content[aria-readonly=true]")).toContainText("Math.max");
      await page.getByRole("button", { name: "Files", exact: true }).click();
      const tree = page.getByRole("navigation", { name: "Files" });
      await tree.getByLabel("Find a file").fill("map.json");
      await tree.getByTitle("src/map.json").click();
      if (!phone) await page.getByRole("button", { name: "Files", exact: true }).click();
      if (phone) await page.locator(".scout-bar-item").getByText("Chat").click();
      await page.getByRole("button", { name: "Where should I look?" }).click();
      await expect(page.getByText(/Follow the requested level/)).toBeVisible();
      if (phone) await code.click();

      await expect(liveStatus(page, initialChecks).first()).toBeVisible();
      const mapTab = page
        .locator(".code-tabs")
        .getByRole("button", { name: "map.json", exact: true });
      await expect(mapTab).toHaveAttribute("title", "src/map.json");
      const source = await readMap(editor);
      await fixMinZoom(editor, source);
      await expectNoHorizontalOverflow(page);

      if (phone) {
        await issue.click();
        await expect(issue).toHaveAttribute("aria-pressed", "true");
        await expect(editor).toBeHidden();
        await expectNoHorizontalOverflow(page);
        await code.click();
        await expect(code).toHaveAttribute("aria-pressed", "true");
        await expect(editor).toBeVisible();
        await expect(editor).toContainText(/"minZoom"\s*:\s*0/);
      }
      const runChecks = page.getByRole("button", { name: "Run checks", exact: true });
      await runChecks.click();
      await expect(liveStatus(page, passedChecks).first()).toBeVisible();

      await page.getByRole("button", { name: "Changes (1)", exact: true }).click();
      const changes = page.locator(".changes-panel");
      await expect(changes.getByText("src/map.json", { exact: true })).toBeVisible();
      await expect(changes.locator('.changes-line[data-kind="remove"] code')).toContainText(
        /"minZoom"\s*:\s*1/,
      );
      await expect(changes.locator('.changes-line[data-kind="add"] code')).toContainText(
        /"minZoom"\s*:\s*0/,
      );
      await expectNoHorizontalOverflow(page);

      if (!phone) {
        await mapTab.click();
        await editor.fill('{"minZoom":');
        await expect(editor).toHaveText('{"minZoom":');
        await expect(liveStatus(page, passedChecks)).toHaveCount(0);
        await page.getByRole("button", { name: "Run checks", exact: true }).click();
        const invalidChecks = /invalid json|[1-9]\d* checks? failed/i;
        await expect(liveStatus(page, invalidChecks).first()).toBeVisible();
        await expect(liveStatus(page, passedChecks)).toHaveCount(0);

        const reset = page.getByRole("button", { name: "Reset demo", exact: true });
        const confirm = page.waitForEvent("dialog").then(async (dialog) => {
          expect(dialog.type()).toBe("confirm");
          await dialog.accept();
        });
        await Promise.all([reset.click(), confirm]);
        await readMap(editor);
        await expect(liveStatus(page, initialChecks).first()).toBeVisible();
        await expect(liveStatus(page, passedChecks)).toHaveCount(0);
        await expectNoHorizontalOverflow(page);
      }

      expect(externalRequests, "external requests while offline").toEqual([]);
      expect(errors, "browser errors").toEqual([]);
    });
  });
}
