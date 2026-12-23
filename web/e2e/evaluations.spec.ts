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
    const table = page.getByRole("table");
    await expect(table).toBeVisible();
    const widths = await table.evaluate((element) => ({
      viewport: document.documentElement.clientWidth,
      page: document.documentElement.scrollWidth,
      right: element.getBoundingClientRect().right,
    }));
    expect(widths.viewport).toBe(390);
    expect(widths.page).toBe(390);
    // Every figure is on screen without scrolling sideways.
    expect(widths.right).toBeLessThanOrEqual(390);
    await page.getByRole("button", { name: "Model and task" }).click();
    await expect(table.getByText("draft · test")).toBeVisible();
  });
}
