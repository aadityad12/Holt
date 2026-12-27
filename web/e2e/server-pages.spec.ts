/** The pages the server draws itself, from the built server, with made-up data. */
import { expect, test, type Page } from "@playwright/test";

const { renderAuditPage } = (await import(
  new URL("../../server/dist/audit-routes.js", import.meta.url).href
)) as typeof import("../../server/src/audit-routes.js");
const { renderPairPage, buildPairScript } = (await import(
  new URL("../../server/dist/auth/pair-routes.js", import.meta.url).href
)) as typeof import("../../server/src/auth/pair-routes.js");

async function expectNothingPastTheEdge(page: Page): Promise<void> {
  const width = page.viewportSize()?.width ?? 0;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
}

test("audit filters keep the selected zone readable and clear the search at 360px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.setContent(
    renderAuditPage(
      { limit: 10, before: undefined, action: "", result: "error", tz: "America/Los_Angeles" },
      [],
      false,
    ),
  );
  await expectNothingPastTheEdge(page);
  const zone = page.getByRole("combobox", { name: "Time zone" });
  expect((await zone.boundingBox())!.width).toBeGreaterThan(300);
  await expect(page.getByText("No matching entries.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Clear filters" })).toHaveAttribute(
    "href",
    "/audit?limit=10&tz=America%2FLos_Angeles",
  );
});

// 1088 is the widest page with entries as blocks, 1089 the narrowest with a table.
for (const width of [390, 1088, 1089, 1280]) {
  test(`the audit log fits ${width} px, with the time and action first`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const row = {
      id: 7,
      ts: "2026-12-24T08:15:30.123Z",
      actor: "a".repeat(200),
      peer: "p".repeat(200),
      action: `test.${"x".repeat(59)}`,
      target: "t".repeat(500),
      result: "refused",
      detail: JSON.stringify({ reason: "d".repeat(900) }),
    } as Parameters<typeof renderAuditPage>[1][number];
    await page.setContent(
      renderAuditPage(
        { limit: 1, before: 8, action: "", result: "", tz: "America/Los_Angeles" },
        [row],
        true,
      ),
    );
    await expectNothingPastTheEdge(page);
    const time = await page.locator("time").boundingBox();
    const action = await page.getByText(row.action).boundingBox();
    const detail = await page.locator("td code").boundingBox();
    if (time === null || action === null || detail === null) throw new Error("not drawn");
    if (width < 1089) {
      expect(time.y).toBeLessThan(action.y);
      expect(action.y).toBeLessThan(detail.y);
    } else {
      expect(time.x).toBeLessThan(action.x);
      expect(action.x).toBeLessThan(detail.x);
    }
  });
}

for (const width of [390, 1280]) {
  test(`pairing at ${width} px says what went wrong`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    let status = 401;
    await page.route("**/pair", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status, json: {} })
        : route.fulfill({ contentType: "text/html", body: renderPairPage() }),
    );
    await page.route("**/pair.js", (route) =>
      route.fulfill({ contentType: "text/javascript", body: buildPairScript("/") }),
    );
    await page.goto("/pair");
    await page.getByLabel("Pairing code").fill("7K3M-Q9XD-4HTA");
    await page.getByRole("button", { name: "Pair" }).click();
    await expect(page.getByRole("status")).toContainText(
      "It may be mistyped, already used or older than 5 minutes.",
    );
    await expectNothingPastTheEdge(page);
    status = 429;
    await page.getByRole("button", { name: "Pair" }).click();
    await expect(page.getByRole("status")).toContainText("Wait 10 minutes");
    await expectNothingPastTheEdge(page);
  });
}
