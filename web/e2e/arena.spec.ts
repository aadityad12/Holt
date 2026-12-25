/** Arena in the built app, under Holt's CSP: hostile names stay text, and a phone needs no sideways scroll. */
import { expect, test, type Page } from "@playwright/test";
import {
  ESTIMATE,
  FINISHED,
  match,
  matchId,
  MODELS,
  RECIPES,
  RUNNING,
  run,
  summary,
  TASKS,
  WON,
} from "../tests/fixtures/arena.js";
import { expectFits } from "./fits.js";
import { PAYLOAD } from "./hostile.mjs";

const BASE = "http://127.0.0.1:4173";
/** Markup, and a word with no place to break. */
const hostile = (marker: string) => `MARK-${marker} ${PAYLOAD} ${"x".repeat(300)}`;

async function watch(page: Page): Promise<string[]> {
  const seen: string[] = [];
  await page.exposeFunction("reportViolation", (text: string) => seen.push(text));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      void (
        window as unknown as { reportViolation: (text: string) => Promise<void> }
      ).reportViolation(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error") seen.push(message.text());
  });
  page.on("pageerror", (error) => seen.push(error.message));
  page.on("dialog", (dialog) => {
    seen.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol !== "data:" && url.origin !== BASE) seen.push(request.url());
  });
  return seen;
}

/** Answers Arena's requests, and records what was posted. */
async function serve(page: Page, answers: Record<string, unknown>): Promise<string[]> {
  const posted: string[] = [];
  await page.route("**/api/chat/models", (route) => route.fulfill({ json: MODELS }));
  await page.route("**/api/arena/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const key = `${route.request().method()} ${pathname}`;
    if (key.startsWith("POST")) posted.push(pathname);
    return key in answers
      ? route.fulfill({ json: answers[key] })
      : route.fulfill({ status: 404, json: { error: "not found" } });
  });
  return posted;
}

async function expectSafe(page: Page, markers: string[]): Promise<void> {
  for (const marker of markers) {
    await expect(page.getByText(`MARK-${marker}`).first(), marker).toBeAttached();
  }
  const found = await page.evaluate(() => [
    ...("__xss" in window ? ["a payload ran"] : []),
    ...[
      ...document.querySelectorAll(
        "main script, main iframe, main img, main form[action], main a[href^='javascript' i], main [style]",
      ),
    ].map((element) => element.outerHTML.slice(0, 80)),
  ]);
  expect(found).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
}

for (const theme of ["light", "dark"] as const) {
  test(`hostile Arena text is inert and fits a 390px phone, ${theme}`, async ({ page }) => {
    const seen = await watch(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    const tasks = TASKS.map((task) => ({ ...task, title: hostile("task") }));
    const recipes = RECIPES.map((recipe) => ({ ...recipe, name: hostile("setup") }));
    const played = match([
      run("opus-high", 1),
      run("sonnet-team", 1, { status: "failed", failure: hostile("failure"), check_passed: null }),
    ]);
    const running = { ...RUNNING, id: matchId("2") };
    const results = {
      ...WON,
      groups: WON.groups.map((group) => ({
        ...group,
        task_title: hostile("task"),
        setups: group.setups.map((setup) => ({ ...setup, recipe_name: hostile("setup") })),
      })),
    };
    const estimate = {
      ...ESTIMATE,
      setups: ESTIMATE.setups.map((setup) => ({
        ...setup,
        recipe_name: hostile("setup"),
        unavailable_reason: null as string | null,
      })),
    };
    await serve(page, {
      "GET /api/arena/tasks": { tasks },
      "GET /api/arena/recipes": { recipes },
      "GET /api/arena/matches": {
        matches: [summary(played), summary(running)],
        waiting: [
          {
            id: "match-00000000000000aa",
            task_id: tasks[0]!.id,
            setup_count: 2,
            repeats: 3,
            created_at: new Date().toISOString(),
            reason: "no_estimate",
          },
        ],
        leftover: true,
      },
      [`GET /api/arena/matches/${played.id}`]: { match: played },
      [`GET /api/arena/matches/${running.id}`]: { match: running },
      "GET /api/arena/results": results,
      "POST /api/arena/estimate": estimate,
    });

    await page.goto("/arena");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByRole("region", { name: "Results chart" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Waiting for left over quota" })).toBeVisible();
    await page.getByText("All numbers").click();
    await expectSafe(page, ["task", "setup"]);

    await page.goto(`/arena/${played.id}`);
    await page.getByText("Did not run properly").click();
    await expectSafe(page, ["task", "setup", "failure"]);

    await page.goto("/arena/new");
    await page.getByRole("checkbox").first().check();
    await page.getByRole("checkbox").nth(1).check();
    await expectSafe(page, ["task", "setup"]);
    await page.getByRole("button", { name: "See the cost" }).click();
    await expectSafe(page, ["task", "setup"]);
    for (const setup of estimate.setups) setup.unavailable_reason = hostile("reason");
    await page.getByRole("button", { name: "Change" }).click();
    await page.getByRole("button", { name: "See the cost" }).click();
    await expectSafe(page, ["reason"]);

    await page.goto("/arena/setups/new");
    await expect(page.getByRole("heading", { name: "Add a setup" })).toBeVisible();
    await expectSafe(page, []);
    expect(seen).toEqual([]);
  });
}

test("a match starts from More, with the keyboard, after the cost is confirmed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const posted = await serve(page, {
    "GET /api/arena/tasks": { tasks: TASKS },
    "GET /api/arena/recipes": { recipes: RECIPES },
    "GET /api/arena/matches": { matches: [summary(FINISHED)] },
    "GET /api/arena/results": WON,
    [`GET /api/arena/matches/${FINISHED.id}`]: { match: FINISHED },
    [`GET /api/arena/matches/${RUNNING.id}`]: { match: RUNNING },
    "POST /api/arena/estimate": ESTIMATE,
    "POST /api/arena/matches": { match: RUNNING },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("link", { name: "Arena" }).click();
  await page.getByRole("link", { name: "New match" }).click();
  await page.getByRole("checkbox", { name: /Opus/ }).press("Space");
  await page.getByRole("checkbox", { name: /Sonnet/ }).press("Space");
  await page.getByRole("button", { name: "See the cost" }).press("Enter");
  await expect(page.getByRole("heading", { name: "About $1.83" })).toBeFocused();
  expect(posted).toEqual(["/api/arena/estimate"]);
  await page.getByRole("button", { name: "Start 6 runs" }).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/arena/${RUNNING.id}$`));
  await expect(page.getByRole("progressbar", { name: "Runs finished" })).toBeVisible();
  expect(posted).toEqual(["/api/arena/estimate", "/api/arena/matches"]);
});

test("waiting for left over quota fits 360px", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const waiting = {
    id: "match-00000000000000aa",
    task_id: TASKS[0]!.id,
    setup_count: 2,
    repeats: 3,
    created_at: new Date().toISOString(),
    reason: "no_estimate",
  };
  await serve(page, {
    "GET /api/arena/tasks": { tasks: TASKS },
    "GET /api/arena/recipes": { recipes: RECIPES },
    "GET /api/arena/matches": { matches: [], waiting: [waiting], leftover: true },
    "GET /api/arena/results": WON,
    "POST /api/arena/estimate": ESTIMATE,
  });
  await page.goto("/arena/new");
  await page.getByRole("checkbox", { name: /Opus/ }).check();
  await page.getByRole("checkbox", { name: /Sonnet/ }).check();
  await page.getByRole("button", { name: "See the cost" }).click();
  await expect(page.getByRole("button", { name: "Start when quota is left over" })).toBeVisible();
  await expectFits(page);

  await page.goto("/arena");
  await expect(page.getByRole("button", { name: /^Remove/ })).toBeVisible();
  await expectFits(page);
});
