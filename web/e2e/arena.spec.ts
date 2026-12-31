/**
 * Arena in the built app, under Holt's CSP: hostile text stays text, a phone needs no sideways
 * scroll, a match starts by keyboard.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  answers,
  BROKEN,
  estimate,
  evidence,
  FINISHED,
  match,
  matchId,
  missed,
  RECIPES,
  RESULTS,
  run,
  RUNNING,
  summary,
  TASKS,
  unfinished,
  UNCHECKED,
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

/** Answers Arena's requests, and records them. */
async function serve(page: Page, over: Record<string, unknown> = {}): Promise<string[]> {
  const table: Record<string, unknown> = { ...answers(), ...over };
  const asked: string[] = [];
  await page.route(/\/api\/(?:arena\/|chat\/models|projects$)/, (route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    asked.push(key);
    if (key === "POST /api/arena/estimate" && !(key in table)) {
      return route.fulfill({ json: estimate(request.postDataJSON() as never) });
    }
    return key in table
      ? route.fulfill({ json: table[key] })
      : route.fulfill({ status: 404, json: { error: "not found" } });
  });
  return asked;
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

const WAITING = {
  id: matchId("9"),
  task_id: TASKS[0]!.id,
  setup_count: 2,
  repeats: 3,
  created_at: new Date().toISOString(),
  reason: "no_estimate",
};

for (const theme of ["light", "dark"] as const) {
  test(`hostile Arena text is inert and fits a 390px phone, ${theme}`, async ({ page }) => {
    const seen = await watch(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    const tasks = TASKS.map((task) => ({
      ...task,
      title: hostile("task"),
      summary: hostile("summary"),
    }));
    const recipes = RECIPES.map((recipe) => ({ ...recipe, name: hostile("setup") }));
    const played = match("1", [
      run("opus-high", 1, missed(3)),
      unfinished("sonnet-team", 1, { status: "failed", failure: hostile("failure") }),
    ]);
    const named = <T extends object>(rows: T[]) =>
      rows.map((row) => ({ ...row, recipe_name: hostile("setup") }));
    const first = played.runs[0]!;
    const asked = estimate({
      task_id: tasks[0]!.id,
      repeats: 3,
      setups: [{ recipe_id: "opus-high" }, { recipe_id: "sonnet-team", recipe_version: 2 }],
    });
    await serve(page, {
      "GET /api/arena/tasks": { tasks },
      [`GET /api/arena/tasks/${tasks[0]!.id}`]: {
        task: tasks[0],
        instructions: hostile("instructions"),
        files: [hostile("file")],
      },
      "GET /api/arena/recipes": { recipes },
      "GET /api/arena/recipes/opus-high": {
        recipe: recipes[0],
        versions: [{ ...recipes[0], version: 2 }, RECIPES[0]],
      },
      "GET /api/arena/matches": {
        matches: [summary(played), summary(RUNNING)],
        waiting: [WAITING],
        leftover: true,
      },
      [`GET /api/arena/matches/${played.id}`]: {
        match: { ...played, contenders: named(played.contenders) },
      },
      [`GET /api/arena/runs/${first.id}/evidence`]: {
        ...evidence(first.id),
        diff: `diff --git a/x b/x\n--- a/x\n+++ b/${hostile("path").replaceAll("\n", " ")}\n@@ -1 +1 @@\n+${hostile("diff")}`,
        answer: `${hostile("answer")}\n\n![](https://example.com/spy.png)`,
        steps: [
          { at: 1, kind: "tool", text: hostile("step") },
          {
            at: 2,
            kind: "refused",
            text: `MARK-why <b>${"x".repeat(300)}\n${hostile("call")}`,
          },
        ],
        cases: [{ name: hostile("case").slice(0, 300), passed: false }],
        check_output: hostile("output"),
        error: hostile("error").slice(0, 1_000),
      },
      "GET /api/arena/results": {
        ...RESULTS,
        groups: RESULTS.groups.map((group) => ({
          ...group,
          task_title: hostile("task"),
          setups: named(group.setups),
        })),
        rankings: RESULTS.rankings.map((ranking) => ({ ...ranking, rows: named(ranking.rows) })),
      },
      "POST /api/arena/estimate": {
        ...asked,
        setups: named(asked.setups).map((setup) => ({
          ...setup,
          unavailable_reason: hostile("reason"),
        })),
      },
    });

    await page.goto("/arena");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByText("Result vs. usage").click();
    await expect(page.getByRole("figure")).toBeVisible();
    await expect(page.getByRole("region", { name: "Waiting for spare quota" })).toBeVisible();
    await expectSafe(page, ["task", "setup"]);
    const pages: [string, string[]][] = [
      ["/arena/tasks", ["task", "summary"]],
      [`/arena/tasks/${tasks[0]!.id}`, ["task", "instructions", "file"]],
      ["/arena/new?setup=opus-high&setup=sonnet-team", ["task", "summary", "setup", "reason"]],
      [`/arena/${played.id}`, ["task", "setup", "error", "path", "diff"]],
      [`/arena/${played.id}?tab=answer`, ["answer"]],
      [`/arena/${played.id}?tab=tests`, ["case", "output"]],
      [`/arena/${played.id}/runs/${first.id}`, ["task", "setup", "error", "path", "diff"]],
      [`/arena/${played.id}/runs/${first.id}?tab=tests`, ["case", "output"]],
      [`/arena/${played.id}/runs/${first.id}?tab=steps`, ["step", "why", "call"]],
      [`/arena/${played.id}/runs/${first.id}?tab=answer`, ["answer"]],
      [`/arena/${played.id}/runs/${played.runs[1]!.id}`, ["failure"]],
      ["/arena/setups", ["setup"]],
      ["/arena/setups/opus-high", ["setup"]],
    ];
    for (const [path, markers] of pages) {
      await page.goto(path);
      await expectSafe(page, markers);
    }
    expect(seen).toEqual([]);
  });
}

test("every Arena page fits a 360px phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await serve(page, {
    "GET /api/arena/matches": {
      matches: [RUNNING, UNCHECKED, BROKEN, FINISHED].map(summary),
      waiting: [WAITING],
      leftover: true,
    },
  });
  for (const [path, landmark] of [
    ["/arena", "Matches"],
    ["/arena/tasks", "Arena"],
    ["/arena/tasks/own-settings-page", "Instructions"],
    ["/arena/tasks/new", "New task"],
    ["/arena/new?setup=opus-high&vary=opus-high@1", "Estimate"],
    [`/arena/${RUNNING.id}`, "2 of 6 runs done."],
    [`/arena/${BROKEN.id}`, "Request log summary"],
    [`/arena/${FINISHED.id}?right=codex@1&run=2`, "Env file parser"],
    [
      `/arena/${FINISHED.id}/runs/${FINISHED.runs[1]!.id}`,
      "Sonnet 5.6 with a reviewer, run 1 of 3",
    ],
    ["/arena/setups", "Arena"],
    ["/arena/setups/sonnet-team", "Sonnet 5.6 with a reviewer"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: landmark, exact: true })).toBeVisible();
    await expectFits(page);
  }
});

test("a match starts from More, with the keyboard, after the estimate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const asked = await serve(page, {
    "GET /api/arena/matches": { matches: [summary(FINISHED)] },
    "POST /api/arena/matches": { match: RUNNING },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("link", { name: "Arena" }).click();
  await page.getByRole("link", { name: "New match" }).click();
  await page.getByLabel("Task", { exact: true }).selectOption("s-env-template");
  await page.getByRole("checkbox", { name: /^Opus/ }).press("Space");
  await page.getByRole("checkbox", { name: /^Sonnet/ }).press("Space");
  await expect(page.getByText("About $1.87")).toBeVisible();
  expect(asked).not.toContain("POST /api/arena/matches");
  await page.getByRole("button", { name: "Start 2 runs" }).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/arena/${RUNNING.id}$`));
  await expect(page.getByRole("progressbar", { name: "Runs finished" })).toBeVisible();
});

test("two setups stand beside each other, and one at a time where that is too narrow", async ({
  page,
}) => {
  await serve(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/arena/${FINISHED.id}`);
  const [opus, sonnet, codex] = ["Opus 5.6", "Sonnet 5.6 with a reviewer", "GPT-6.3 Astra"].map(
    (name) => page.getByRole("region", { name, exact: true }),
  );
  await expect(opus!.getByText("src/parse.mjs")).toBeVisible();
  await expect(sonnet!.getByText("src/parse.mjs")).toBeVisible();
  const boxes = await Promise.all([opus!.boundingBox(), sonnet!.boundingBox()]);
  expect(boxes[0]!.y).toBe(boxes[1]!.y);
  expect(boxes[0]!.width).toBe(boxes[1]!.width);
  const sides = page.getByLabel("Setup to show");
  await expect(sides).toBeHidden();
  await page.getByLabel("Second setup to compare").selectOption("GPT-6.3 Astra");
  await expect(codex!).toBeVisible();

  for (const width of [700, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await sides.selectOption("Opus 5.6");
    await expect(codex!).toBeHidden();
    await expect(opus!).toBeVisible();
    await sides.selectOption("GPT-6.3 Astra");
    await expect(codex!).toBeVisible();
    await expect(opus!).toBeHidden();
    await page.getByRole("button", { name: /^Run 2/ }).click();
    await expect(codex!.getByText("Out of time, 9 of 16")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});
