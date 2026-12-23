import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/** The LaTeX components on a page of their own, under Holt's real security headers. */
const HARNESS = "/latex-harness/";
const page1 = (page: Page) => page.getByRole("img", { name: /^Resume, page 1 of/ });
const drawn = (page: Page) => expect(page1(page)).toHaveAttribute("data-drawn", "true");
const editor = (page: Page) => page.getByRole("textbox", { name: "LaTeX source of the resume" });
const compile = (page: Page) => page.getByRole("button", { name: "Compile" }).click();

/** How much of page 1 is dark: 0 for a blank page. */
const inked = (page: Page) =>
  page1(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
    let dark = 0;
    for (let at = 0; at < data.length; at += 4) if (data[at + 3]! > 0 && data[at]! < 128) dark += 1;
    return dark / (data.length / 4);
  });

test.beforeEach(async ({ page }) => {
  // Anything the policy blocks, and any error, fails the test.
  const problems: string[] = [];
  await page.exposeFunction("reportProblem", (text: string) => problems.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report = (window as unknown as { reportProblem: (text: string) => void }).reportProblem;
      report(`${event.violatedDirective} blocked ${event.blockedURI}`);
    });
  });
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  (page as Page & { problems?: string[] }).problems = problems;
});
test.afterEach(({ page }) => {
  expect((page as Page & { problems?: string[] }).problems).toEqual([]);
});

test("shows the PDF under the strict policy, with its text for a screen reader", async ({
  page,
}) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(HARNESS);
  await drawn(page);
  expect(await inked(page)).toBeGreaterThan(0.01);
  await expect(page.locator(".latex-page")).toContainText("Fernhollow Institute of Technology");
  // The worker and everything else come from Holt itself.
  expect(requests.some((url) => /pdf\.worker/.test(url))).toBe(true);
  for (const url of requests) expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4173\//);
});

test("loads pdf.js only when there is a PDF to show", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(`${HARNESS}?state=new`);
  await expect(editor(page)).toBeVisible();
  await page.getByRole("tab", { name: "PDF" }).click();
  await expect(page.getByText("There is no PDF yet.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download PDF" })).toBeDisabled();
  expect(requests.filter((url) => /assets\/pdf/.test(url))).toEqual([]);
  await compile(page);
  await drawn(page);
  expect(requests.filter((url) => /assets\/pdf/.test(url)).length).toBeGreaterThan(0);
});

test("an error names its line and keeps the last PDF", async ({ page }) => {
  await page.goto(HARNESS);
  await drawn(page);
  const before = await inked(page);
  await page.getByRole("tab", { name: "LaTeX" }).click();
  const source = await editor(page).inputValue();
  const line = source.split("\n").indexOf("\\section{Skills}") + 1;
  await editor(page).fill(source.replace("\\section{Skills}", "\\sektion{Skills}"));
  await expect(page.getByText("The PDF does not have your latest changes.")).toBeVisible();
  await compile(page);
  await expect(page.getByRole("alert")).toContainText(`(line ${String(line)})`);
  await expect(page.getByRole("alert")).toContainText("Undefined control sequence.");

  await page.getByRole("tab", { name: "PDF" }).click();
  await expect(page.getByText("The PDF is from the last version that compiled.")).toBeVisible();
  await drawn(page);
  expect(await inked(page)).toBeCloseTo(before, 3);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PDF" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("resume.pdf");
  expect((await readFile(await file.path())).subarray(0, 5).toString()).toBe("%PDF-");

  await page.getByRole("button", { name: `Go to line ${String(line)}` }).click();
  await expect(editor(page)).toBeFocused();
  const selected = await editor(page).evaluate((element) => {
    const area = element as HTMLTextAreaElement;
    return area.value.slice(area.selectionStart, area.selectionEnd);
  });
  expect(selected).toBe("\\sektion{Skills}");
  await expect(page.locator('.latex-lines [data-error="true"]')).toBeInViewport();
});

test("works by keyboard alone", async ({ page }) => {
  await page.goto(HARNESS);
  await drawn(page);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("tab", { name: "PDF" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "LaTeX" })).toBeFocused();
  for (const name of ["Compile", "Download PDF"]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name })).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("% Second page\n");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByText("This resume is 2 pages long. Keep it to one page.")).toBeVisible();
  await expect(page.getByRole("tab", { name: "PDF" })).toBeFocused();
  for (let step = 0; step < 4; step += 1) await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
  await page.getByRole("button", { name: "Zoom in" }).press("Enter");
  await expect(page.getByLabel("Zoom level")).toHaveText("150%");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("region", { name: "Resume PDF" })).toBeFocused();
});

test("a PDF that cannot be shown can still be downloaded", async ({ page }) => {
  await page.goto(`${HARNESS}?state=broken`);
  await expect(page.getByRole("alert")).toContainText("could not be shown here");
  await expect(page.getByRole("button", { name: "Download PDF" })).toBeEnabled();
});

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`fits ${String(width)} px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme: theme });
      const shots = process.env["SCREENSHOT_DIR"];
      const shot = async (name: string): Promise<void> => {
        // Nothing may make the page itself scroll sideways.
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow, name).toBeLessThanOrEqual(0);
        if (shots === undefined) return;
        mkdirSync(shots, { recursive: true });
        const path = join(shots, `${name}-${String(width)}-${theme}.png`);
        await page.screenshot({ path, fullPage: true });
      };
      await page.goto(HARNESS);
      await drawn(page);
      const sideways = await page
        .getByRole("region", { name: "Resume PDF" })
        .evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(sideways).toBe(0);
      await shot("pdf");
      await page.getByRole("button", { name: "Zoom in" }).click();
      await drawn(page);
      await shot("pdf-zoomed");
      await page.getByRole("tab", { name: "LaTeX" }).click();
      await shot("latex");

      // The numbers stay beside their lines although long lines wrap.
      const heights = await page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>(".latex-editor textarea")!;
        return [area.clientHeight, area.scrollHeight];
      });
      expect(Math.abs(heights[0]! - heights[1]!)).toBeLessThanOrEqual(1);

      const source = await editor(page).inputValue();
      await editor(page).fill(`% Second page\n${source}`);
      await compile(page);
      await expect(page.getByText("2 pages long")).toBeVisible();
      await expect(page.getByRole("img", { name: "Resume, page 2 of 2" })).toHaveAttribute(
        "data-drawn",
        "true",
      );
      await shot("too-long");
      await page.getByRole("tab", { name: "LaTeX" }).click();
      await editor(page).fill(source.replace("\\section{Skills}", "\\sektion{Skills}"));
      await compile(page);
      await page.getByRole("button", { name: /^Go to line/ }).click();
      await shot("error-latex");
      await page.getByRole("tab", { name: "PDF" }).click();
      await shot("error-pdf");
    });
  }
}
