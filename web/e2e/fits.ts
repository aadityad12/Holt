import { expect, type Page } from "@playwright/test";

/** Everything one can press that is smaller than a finger, and every field that would zoom. */
function tooSmall(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const wrong: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      "a[href], button, summary, select, input, textarea",
    )) {
      // A label presses its field, and the button of a row covers all of the row.
      if (element.matches("input:disabled")) continue;
      const target = element.matches(".pick-item-open, .item-row-toggle")
        ? element.closest(".pick-item, .item-row-head")
        : element.closest("label");
      const { width, height } = (target ?? element).getBoundingClientRect();
      const style = getComputedStyle(element);
      if (width < 2 || style.visibility === "hidden") continue;
      const name = `${element.tagName} ${element.getAttribute("aria-label") ?? element.textContent}`;
      // A link among words is as tall as they are.
      if (
        style.display !== "inline" &&
        !element.matches(".chat-key") &&
        (width < 44 || height < 44)
      )
        wrong.push(`${name}: ${Math.round(width)}x${Math.round(height)}`);
      if (
        element.matches("input:not([type=checkbox], [type=radio]), select, textarea") &&
        parseFloat(style.fontSize) < 16
      )
        wrong.push(`${name}: ${style.fontSize}`);
    }
    return wrong;
  });
}

/** Nothing past the edge, and everything large enough for a phone. */
export async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
  expect(await tooSmall(page)).toEqual([]);
}
