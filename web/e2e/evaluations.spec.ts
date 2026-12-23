import { expect, test } from "@playwright/test";
import { EVALUATIONS } from "../tests/fixtures/evaluations.js";

for (const theme of ["light", "dark"] as const) {
  test(`evaluations fit a 390px viewport in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    await page.route("**/api/evaluations", (route) => route.fulfill({ json: EVALUATIONS }));
    await page.goto("/evaluations");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const heading = page.getByRole("heading", { name: "Evaluations" });
    await expect(heading).toBeVisible();
    const region = page.getByRole("region", { name: "Evaluation comparison table" });
    await expect(region.getByRole("table")).toBeVisible();
    const widths = await region.evaluate((element) => ({
      viewport: document.documentElement.clientWidth,
      page: document.documentElement.scrollWidth,
      region: element.clientWidth,
      table: element.scrollWidth,
    }));
    expect(widths.viewport).toBe(390);
    expect(widths.page).toBe(390);
    expect(widths.table).toBeGreaterThan(widths.region);
    await region.focus();
    await page.keyboard.press("End");
    await page.getByRole("button", { name: "Project mode and task kind" }).click();
    await expect(region.getByText("draft / test")).toBeVisible();
  });
}
