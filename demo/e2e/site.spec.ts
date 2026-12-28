import { expect, test } from "@playwright/test";

const site = new URL("../../docs/index.html", import.meta.url).href;

for (const width of [320, 390, 768, 1440]) {
  test(`public website at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(site);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    for (const image of await page.locator("header img, figure img, footer img").all()) {
      await image.evaluate((el: HTMLImageElement) => el.decode());
    }
    await page.getByRole("button", { name: "Watch demo" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator("img").evaluate((el: HTMLImageElement) => el.decode());
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("link", { name: "Try it locally" }).click();
    await expect(page).toHaveURL(site + "#demo");
    const commands = await page.locator("code").textContent();
    expect(commands).toContain("pnpm install --frozen-lockfile\npnpm demo");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
    await page.getByRole("button", { name: "Copy commands" }).click();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(commands);
  });
}

test("copies the complete local demo commands", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(site);
  await page.getByRole("button", { name: "Copy commands" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toBe(await page.locator("code").textContent());
});

test("visitors can preview each app without installing Holt", async ({ page }) => {
  await page.goto(site);
  const previews = page.getByRole("group", { name: "Preview Holt apps" });
  for (const [name, caption] of [
    ["OSS Scout", "pull request"],
    ["Applier", "résumé"],
    ["Usage", "providers"],
    ["Chat", "laptop"],
  ] as const) {
    const button = previews.getByRole("button", { name });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("figure")).toHaveCount(1);
    await expect(page.getByRole("figure")).toContainText(caption);
  }
});

test("social cards use the published URL and the shipped image dimensions", async ({ page }) => {
  await page.goto(site);
  const canonical = "https://aadityad12.github.io/Holt/";
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", canonical);
  await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", canonical);
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
    "content",
    "summary_large_image",
  );
  for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
    await expect(page.locator(selector)).toHaveAttribute("content", canonical + "site/holt.png");
  }
  const dimensions = await page.evaluate(async () => {
    const image = new Image();
    image.src = "site/holt.png";
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  expect(dimensions).toEqual([1200, 630]);
});

test("keyboard visitors can switch previews without losing focus", async ({ page }) => {
  await page.goto(site);
  const previews = page.getByRole("group", { name: "Preview Holt apps" });
  await page.getByRole("button", { name: "Watch demo" }).focus();
  for (const [name, key, caption] of [
    ["Chat", "Enter", "laptop"],
    ["OSS Scout", "Space", "pull request"],
    ["Applier", "Enter", "résumé"],
    ["Usage", "Space", "providers"],
  ] as const) {
    const button = previews.getByRole("button", { name, exact: true });
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await page.keyboard.press(key);
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(previews.getByRole("button", { pressed: true })).toHaveCount(1);
    await expect(page.getByRole("figure")).toHaveCount(1);
    await expect(page.getByRole("figure")).toBeVisible();
    await expect(page.getByRole("figure")).toContainText(caption);
  }
});
