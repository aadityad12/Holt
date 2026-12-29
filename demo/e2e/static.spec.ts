import { expect, test } from "@playwright/test";
import { expectFits } from "../../web/e2e/fits.js";

for (const width of [320, 390, 1280]) {
  test(`interactive walkthrough works offline at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 800 });
    await context.setOffline(true);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (/^https?:/.test(request.url())) errors.push(request.url());
    });

    await page.goto(new URL("../../docs/index.html", import.meta.url).href);
    await page.getByRole("link", { name: "Try the demo" }).click();
    await expect(page).toHaveURL(/\/site\/demo\.html$/);
    const issues = page.locator("#issues button");
    await expect(issues).toHaveCount(3);
    await expectFits(page);

    for (const [index, agent] of ["Codex", "Gemini", "Claude Code"].entries()) {
      const issue = issues.nth(index);
      const title = await issue.locator("small").innerText();
      await issue.click();
      await expect(page.locator("#chat h2")).toContainText(title);
      await page.locator("#chat summary").first().click();
      await expect(page.locator("#patch .removed")).toBeVisible();
      await expectFits(page);
      await page.getByRole("button", { name: new RegExp(agent) }).click();
      await expect(page.locator("#agent")).toHaveText(agent);
      await page.getByText(/Show output/).click();
      await expect(page.locator("#output")).toContainText("PASS");
      await page.getByRole("button", { name: /Review changes/ }).click();
      await expect(page.locator("#summary")).toContainText(title);
      await expect(page.locator("#source")).toHaveText(
        (await page.locator("#patch").textContent()) ?? "",
      );
      await expectFits(page);
      await page.getByRole("button", { name: "Back to chat" }).click();
      await page.getByRole("button", { name: /Review changes/ }).click();
      await page.getByRole("button", { name: "Mark reviewed" }).click();
      await expect(page.locator("#recap")).toContainText(agent);
      await expectFits(page);
      await page.getByRole("button", { name: "Pick another issue" }).click();
    }
    await issues.first().click();
    await page.getByRole("button", { name: "Reset demo" }).click();
    await expect(issues.first()).toBeVisible();
    expect(errors).toEqual([]);
  });
}
