import { expect, test } from "@playwright/test";

const AT = "2026-12-23T08:00:00.000Z";
const item = (number: number, headline: string) => ({
  key: `org/upstream#${number}`,
  slug: `org__upstream__${number}`,
  headline,
  repo: "org/upstream",
  status: "suggested",
  mode: "draft",
});
const found = (number: number, state: string, reason: string) => ({
  key: `org/upstream#${number}`,
  state,
  reason,
  url: `https://github.com/org/upstream/issues/${number}`,
  checked_at: AT,
});
const CLOSED = "The issue was closed.";

for (const width of [390, 1280]) {
  test(`shows which picks are gone, and checks before work starts at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.route("**/api/scout", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        json: {
          ...(await response.json()),
          to_do: 3,
          enabled_actions: ["later", "skip", "pair"],
          inbox: [
            {
              id: "ready",
              label: "Ready",
              items: [
                item(7, "Fix the crash when a table has no rows"),
                item(8, "Explain the timeout setting in the docs"),
                item(9, "Accept a trailing comma in lists"),
              ],
            },
          ],
        },
      });
    });
    await page.route("**/api/scout/availability", (route) =>
      route.fulfill({
        json: {
          items: [
            found(7, "free", "Open, not assigned, and no open pull request fixes it."),
            found(8, "maybe", "@ann asked to work on it on 2026-12-20."),
            found(9, "taken", "It is assigned to @ben."),
          ],
        },
      }),
    );
    const bodies: unknown[] = [];
    await page.route("**/api/sessions", async (route) => {
      if (route.request().method() === "GET") {
        const provider = { name: "claude", supports_read_only: true, problems: [], chat: true };
        const providers = [{ ...provider, modes: ["draft", "pair", "own"] }];
        await route.fulfill({ json: { max_sessions: 2, providers, sessions: [] } });
        return;
      }
      bodies.push(route.request().postDataJSON());
      const availability = found(7, "taken", CLOSED);
      await route.fulfill({ status: 409, json: { error: CLOSED, availability } });
    });

    await page.goto("/picks");
    const gone = page.locator("section", {
      has: page.getByRole("heading", { name: /No longer available/ }),
    });
    await expect(gone.last().getByText("It is assigned to @ben.")).toBeVisible();
    await expect(page.getByText("@ann asked to work on it")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`picks-${width}.png`), fullPage: true });

    if (width === 390) await page.getByRole("button", { name: /^Fix the crash/ }).click();
    await page.getByRole("button", { name: /^Work/ }).first().click();
    await expect(page.getByRole("alert").filter({ hasText: CLOSED })).toBeVisible();
    await page.getByRole("button", { name: "Start anyway" }).first().click();
    await expect.poll(() => bodies.length).toBe(2);
    expect(bodies[0]).not.toHaveProperty("start_anyway");
    expect(bodies[1]).toMatchObject({ key: "org/upstream#7", start_anyway: true });
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(wide).toBeLessThanOrEqual(width);
  });
}
