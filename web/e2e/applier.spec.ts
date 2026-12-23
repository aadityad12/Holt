import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ApplierApplication, ApplierContext, ApplierIndex } from "@holt/shared";
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  checkRequest,
  dealbreakerRole,
  HOSTILE,
  index as indexOf,
  preparedRole,
  profile,
  role,
  roleId,
  run,
  TRACKER,
} from "../tests/fixtures/applier.js";

/** Applier's API over made-up roles: what a request changes, the next answer shows. */
async function mockApplier(
  page: Page,
  roles: ApplierApplication[],
  context: ApplierContext = profile(),
) {
  const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const index: ApplierIndex = indexOf(roles);
  await page.route("**/api/applier{,/**}", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/api/applier", "");
    const method = request.method();
    const body = (method === "GET" ? {} : request.postDataJSON()) as Record<string, unknown>;
    if (method !== "GET") {
      checkRequest(method, path, body);
      sent.push({ method, path, body });
    }
    const [, , id, action] = path.split("/");
    const found = roles.find((entry) => entry.id === id);

    if (path === "/context" || path === "/profile") {
      if (method === "PUT" && path === "/profile") Object.assign(context.facts, body);
      else if (method === "PUT") {
        context.documents = [
          ...context.documents.filter(({ name }) => name !== body["name"]),
          body as (typeof context.documents)[number],
        ];
      }
      return route.fulfill({ json: context });
    }
    if (path === "/choice") index.choice = body as ApplierIndex["choice"];
    if (path === "/columns" && method === "POST") {
      index.columns.push({ id: "text-1", label: String(body["label"]), shown: true });
    }
    if (path === "/columns" && method === "PUT") {
      const shown = body["shown"] as string[];
      const rest = index.columns.filter((column) => !shown.includes(column.id));
      index.columns = [
        ...shown.map((key) => ({
          ...index.columns.find((column) => column.id === key)!,
          shown: true,
        })),
        ...rest.map((column) => ({ ...column, shown: false })),
      ];
    }
    if (path === "/prepare") {
      for (const entry of roles.filter((each) => (body["ids"] as string[]).includes(each.id))) {
        entry.status = "preparing";
        entry.latest_run = run({ state: "queued", check: null });
      }
    }
    if (path === "/applications") {
      const same = roles.find((entry) => entry.link === body["link"]);
      if (same && body["allow_duplicate"] !== true) {
        return route.fulfill({ status: 409, json: { error: "duplicate", duplicate: same } });
      }
      const added = role(90 + roles.length, body as Partial<ApplierApplication>);
      roles.unshift(added);
      return route.fulfill({ status: 201, json: added });
    }
    if (found === undefined) return route.fulfill({ json: index });
    if (action === "runs") {
      found.status = "preparing";
      found.latest_run = run({ state: "running", step: body["anyway"] ? "score" : "check" });
    } else if (action === "stop") {
      found.status = "queued";
      found.latest_run = run({ state: "stopped", reason: "stopped", check: null });
    } else if (action === "messages") {
      found.messages.push({
        id: found.messages.length + 1,
        author: "owner",
        text: String(body["text"]),
        created_at: "2026-12-18T10:00:00.000Z",
      });
      found.question_run = run({ state: "running", check: null });
    } else if (method === "PATCH") {
      const { sent: record, cells, ...fields } = body as Partial<ApplierApplication>;
      Object.assign(found, fields);
      Object.assign(found.cells, cells);
      if (record) found.sent = { ...record, recorded_at: "2026-12-18T10:00:00.000Z" };
    }
    return route.fulfill({ json: found });
  });
  return sent;
}

async function expectNoSidewaysScroll(page: Page) {
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
  const frame = page.locator(".applier-table-frame");
  if ((await frame.count()) > 0) {
    expect(await frame.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
      0,
    );
  }
}

for (const width of [1280, 390]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } });

    test("a role goes from its posting to a recorded application", async ({ page }) => {
      const sent = await mockApplier(page, [preparedRole(3)]);
      await page.goto("/applier");
      await expect(page.locator(width === 390 ? ".applier-cards" : ".applier-table")).toBeVisible();

      await page.getByRole("button", { name: "Add role" }).click();
      await page.getByLabel("Link to the posting").fill("https://jobs.example/orchard");
      await page.getByLabel("Text of the posting").fill(`${HOSTILE} We need a tide keeper.`);
      const form = page.getByRole("form", { name: "Add a role" });
      await form.getByRole("button", { name: "Add role" }).click();
      await expect(page.getByText("You may already have this role:")).toBeVisible();
      await page.getByRole("button", { name: "Add it anyway" }).click();
      await expect(page.getByText("Role not named yet was added.")).toBeVisible();
      await expectNoSidewaysScroll(page);

      await page.getByRole("button", { name: "Choose model: Sonnet" }).click();
      await page.getByRole("option", { name: "Opus" }).click();
      await page.getByRole("button", { name: "Prepare: this role" }).click();
      await expect(page.getByText("Step 1 of 3: looking for dealbreakers…")).toBeVisible();
      expect(sent.at(-1)!.body).toEqual({
        choice: { provider: "claude", model: "opus", effort: "high" },
        anyway: false,
      });
      await page.getByRole("button", { name: "Stop preparing this role" }).click();
      await expect(page.getByText("Preparing was stopped.")).toBeVisible();

      const stage = page.getByLabel("Status of Cloud Orchard Technician");
      await stage.selectOption("applied");
      await expect(page.getByLabel("Which version did you send?")).toHaveValue("1");
      await expectNoSidewaysScroll(page);
      await page.getByRole("button", { name: "Move to Applied" }).click();
      await expect(page.getByText("Sent today")).toBeVisible();
      await expect(stage).toHaveValue("applied");
      expect(sent.at(-1)!.body).toMatchObject({ status: "applied", sent: { version: 1 } });

      await page.getByRole("link", { name: "Role not named yet" }).click();
      await page.getByRole("tab", { name: "Posting" }).click();
      await expect(page.getByText(HOSTILE)).toBeVisible();
      await expectNoSidewaysScroll(page);
      await expect(page.locator("img[src='/test-image']")).toHaveCount(0);
      expect(await page.evaluate(() => Reflect.has(window, "hostile"))).toBe(false);
    });

    test("menus, columns and the role page work from the keyboard", async ({ page }) => {
      const sent = await mockApplier(page, [role(1), role(2), dealbreakerRole(4)]);
      await page.goto("/applier");
      const more = page.getByRole("button", { name: "More for the tracker" });
      await more.focus();
      await page.keyboard.press("Enter");
      const all = page.getByRole("menuitem", { name: "Prepare all: 2 roles with Sonnet · High" });
      await expect(all).toBeFocused();
      await expectNoSidewaysScroll(page);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.getByLabel("New text column").fill("Contact");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Move Contact earlier" }).click();
      expect(sent.at(-1)!.body).toEqual({
        shown: ["company", "role", "status", "score", "text-1", "sent"],
      });
      await page.getByRole("button", { name: "Done" }).click();
      await page.getByRole("button", { name: "Add Contact" }).first().click();
      await page.keyboard.type("Ada at the front desk");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("button", { name: /Contact: Ada/ })).toBeVisible();
      await expectNoSidewaysScroll(page);

      await more.click();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
      expect(sent.some(({ path }) => path === "/prepare")).toBe(false);
      await more.click();
      await all.click();
      await page.getByRole("button", { name: "Prepare 2 roles" }).click();
      await expect(page.getByText("Waiting for its turn…")).toHaveCount(2);

      await expect(page.getByText("Applicants must be citizens.")).toBeVisible();
      await page.getByRole("button", { name: "More for Signal Engineer" }).click();
      await page.getByRole("menuitem", { name: "Prepare anyway" }).click();
      expect(sent.at(-1)!.body).toMatchObject({ anyway: true });
    });

    test("My profile takes a long text whole and refuses one that is too long", async ({
      page,
    }) => {
      const sent = await mockApplier(page, [], profile({ documents: [] }));
      await page.goto("/applier/profile");
      await page.getByRole("button", { name: "Write About me" }).click();
      const text = "Built a made-up wind gauge. ".repeat(6000);
      await page.getByLabel("Text", { exact: true }).fill(text);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Edit about-me.md" })).toBeVisible();
      expect(sent.at(-1)!.body).toEqual({ name: "about-me.md", text, use: "about" });

      await page.getByRole("button", { name: "Edit about-me.md" }).click();
      await page.getByLabel("about-me.md").fill(text + text);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText("so it was not saved");
      expect(sent).toHaveLength(1);
      await expectNoSidewaysScroll(page);
    });
  });
}

if (process.env["HOLT_APPLIER_SCREENSHOTS"]) {
  const directory = process.env["HOLT_APPLIER_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures Applier at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        mkdirSync(directory, { recursive: true });
        const shot = async (name: string) => {
          await expectNoSidewaysScroll(page);
          await page.screenshot({
            path: join(directory, `${name}-${width}-${colorScheme}.png`),
            fullPage: true,
          });
        };
        await mockApplier(page, TRACKER());
        await page.goto("/applier");
        await expect(page.getByText("Signal Engineer")).toBeVisible();
        await shot("tracker");
        await page.getByLabel("Status of Cloud Orchard Technician").selectOption("applied");
        await shot("tracker-sent");
        await page.getByRole("button", { name: "More for the tracker" }).click();
        await page.getByRole("menuitem", { name: "Change columns" }).click();
        await shot("tracker-columns");
        await page.goto(`/applier/roles/${roleId(3)}`);
        await expect(page.getByText("Check these before you send it")).toBeVisible();
        await shot("role");
        for (const tab of ["Fit", "Posting", "Chat"]) {
          await page.getByRole("tab", { name: tab }).click();
          await shot(`role-${tab.toLowerCase()}`);
        }
        await page.goto("/applier/profile");
        await expect(page.getByText("about-me.md")).toBeVisible();
        await shot("profile");
        await page.getByRole("button", { name: "Edit projects.md" }).click();
        await shot("profile-edit");
      });
    }
  }
}
