import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApplierApplication,
  ApplierContext,
  ApplierIndex,
  ApplierMessage,
  ApplierPart,
} from "@holt/shared";
import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import {
  checkRequest,
  dealbreakerRole,
  HOSTILE,
  index as indexOf,
  plainMessage,
  preparedRole,
  profile,
  role,
  roleId,
  run,
  TRACKER,
  unreadRole,
  version,
} from "../tests/fixtures/applier.js";
import { expectFits } from "./fits.js";

/** A real PDF of the built-in template, whatever the source says. */
const PDF = fileURLToPath(new URL("latex/public/resume.pdf", import.meta.url));

/** Applier's API over made-up roles: what a request changes, the next answer shows. */
async function mockApplier(
  page: Page | BrowserContext,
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
    const [, , id, action, item] = path.split("/");
    const found = roles.find((entry) => entry.id === id);

    if (path.endsWith("/lines")) return route.fulfill({ json: { start: 4, end: 4 } });
    if (path.endsWith("/pdf")) {
      return route.fulfill({ path: PDF, contentType: "application/pdf" });
    }
    if (path.endsWith("/txt")) return route.fulfill({ body: `Words of ${path}` });
    if (path.startsWith("/templates/")) {
      const part = path.split("/")[2] as ApplierPart;
      const own = body as { name: string; source: string };
      context.templates[part] = { ...own, pages: 1, error: null };
      return route.fulfill({ json: context });
    }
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
    if (path === "/links") {
      const link = String(body["link"]);
      const same = roles.find((entry) => entry.link === link);
      if (same) {
        return route.fulfill({ status: 409, json: { error: "duplicate", duplicate: same } });
      }
      const isUnread = link.includes("linkedin");
      const number = 80 + roles.length;
      const added = isUnread
        ? unreadRole(number, { link })
        : role(number, { link, role: "Tide Keeper", company: "Glass Orchard" });
      roles.unshift(added);
      const problem = isUnread ? "sign_in" : null;
      return route.fulfill({ status: 201, json: { application: added, problem } });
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
        ...plainMessage,
        selection: (body["selection"] ?? null) as ApplierMessage["selection"],
      });
      found.question_run = run({ state: "running", check: null });
    } else if (action === "suggestions") {
      const { suggestion } = found.messages.find(({ id: known }) => String(known) === item)!;
      if (path.endsWith("/reject")) suggestion!.state = "rejected";
      else {
        const number = found.versions.length + 1;
        const base = found.versions[0]!;
        const resume = base.resume.replace(suggestion!.before, suggestion!.after);
        found.versions.unshift(version({ ...base, version: number, source: "owner", resume }));
        found.latest_version = number;
        Object.assign(suggestion!, { state: "accepted", saved_version: number });
        return route.fulfill({ json: { ok: true, version: number, application: found } });
      }
    } else if (action === "compile") {
      const { part, source } = body as { part: ApplierPart; source: string };
      if (source.includes("\\sektion")) {
        const message = "Undefined control sequence.";
        return route.fulfill({ json: { ok: false, error: { code: "tex", message, line: 3 } } });
      }
      const number = found.versions.length + 1;
      const base = found.versions[0]!;
      found.versions.unshift(
        version({ ...base, version: number, source: "owner", [part]: source }),
      );
      found.latest_version = number;
      return route.fulfill({ json: { ok: true, version: number, application: found } });
    } else if (method === "PATCH") {
      const { sent: record, cells, ...fields } = body as Partial<ApplierApplication>;
      Object.assign(found, fields);
      found.needs_posting = found.posting === "";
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

/** Drags over the resume's words, from the start of one to the end of another. */
async function highlight(page: Page, first: string, last = first, beyond = -0.2) {
  const piece = (word: string) =>
    page.locator(".latex-text-layer span").filter({ hasText: word }).first();
  // Where the word is within its piece of text.
  const box = (word: string) =>
    piece(word).evaluate((element, wanted) => {
      const node = element.firstChild!;
      const at = node.textContent!.indexOf(wanted);
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + wanted.length);
      const { left, right, top, height } = range.getBoundingClientRect();
      return { left, right, y: top + height / 2 };
    }, word);
  await piece(first).evaluate((element) => element.scrollIntoView({ block: "center" }));
  const from = await box(first);
  const to = await box(last);
  await page.mouse.move(from.left + 0.5, from.y);
  await page.mouse.down();
  await page.mouse.move((from.left + to.right) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.right + beyond, to.y, { steps: 4 });
  await page.mouse.up();
}

/** An answer of Holt's that suggests to change one line of the resume. */
const SUGGESTED: ApplierMessage = {
  id: 2,
  author: "holt",
  text: "The number says more than the tool does, so it comes first.",
  created_at: "2026-12-18T10:01:00.000Z",
  selection: null,
  suggestion: {
    state: "open",
    part: "resume",
    version: 1,
    start: 4,
    end: 4,
    before: "\\textbf{Wind gauge:} calibrated a six-cup wind gauge in Python.",
    after: "\\textbf{Wind gauge:} cut the error of a six-cup wind gauge from 9\\% to 2\\%.",
    saved_version: null,
  },
};

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test("the list shows more than one role, and a role its document, on the first screen", async ({
    page,
  }) => {
    await mockApplier(page, [preparedRole(3), role(4), role(5)]);
    await page.goto("/applier");
    const cards = page.locator(".applier-card");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(1)).toBeInViewport({ ratio: 1 });
    await expectFits(page);
    // Across from the title, and not on a line of its own.
    const title = await page.getByRole("heading", { level: 1 }).boundingBox();
    const add = await page.getByRole("button", { name: "Add role" }).boundingBox();
    expect(Math.abs(add!.y + add!.height / 2 - (title!.y + title!.height / 2))).toBeLessThan(4);

    await page.getByRole("link", { name: "Cloud Orchard Technician", exact: true }).first().tap();
    const paper = page.getByRole("img", { name: "Resume, page 1 of 1" });
    await expect(paper).toBeVisible();
    // Even under a warning about what the document says.
    await expect(page.getByText("Check these before you send it")).toBeVisible();
    await expect(paper).toBeInViewport();
    await expectFits(page);

    await expect(page.getByRole("button", { name: "Edit details" })).toBeHidden();
    await page.getByRole("tab", { name: "Posting" }).tap();
    await page.getByRole("button", { name: "Edit details" }).tap();
    await expect(page.getByRole("textbox", { name: "Company" })).toBeVisible();
    await expectFits(page);
    await page.getByRole("button", { name: "Cancel" }).tap();
    await expect(page.getByRole("button", { name: "Edit details" })).toBeVisible();
  });
});

for (const width of [1280, 390]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : 900 } });

    test("a role goes from its posting to a recorded application", async ({ page }) => {
      const sent = await mockApplier(page, [preparedRole(3)]);
      await page.goto("/applier");
      await expect(page.locator(width === 390 ? ".applier-cards" : ".applier-table")).toBeVisible();

      await page.getByRole("button", { name: "Add role" }).click();
      await page.getByRole("button", { name: "Paste the text" }).click();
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
      await expect(page.getByText("Step 1 of 4: looking for dealbreakers…")).toBeVisible();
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

    test("roles come from several links, and one waits for its text", async ({ page }) => {
      const sent = await mockApplier(page, []);
      await page.goto("/applier");
      await page.getByRole("button", { name: "Add role" }).click();
      await page
        .getByLabel("Links to the postings")
        .fill("https://jobs.example/orchard/7\nhttps://www.linkedin.com/jobs/view/7");
      await page.getByRole("button", { name: "Read 2 links" }).click();
      await expect(page.getByText("Holt has gone through the links.")).toBeVisible();
      await expectNoSidewaysScroll(page);
      expect(sent.map(({ path }) => path)).toEqual(["/links", "/links"]);
      await page.getByRole("button", { name: "Done" }).click();
      await page.getByRole("link", { name: "Add the posting: Role not named yet" }).click();
      await page.getByLabel("Text of the posting").fill("We need a tide keeper.");
      await expectNoSidewaysScroll(page);
      await page.getByRole("button", { name: "Save posting" }).click();
      await expect(page.getByRole("button", { name: /^Prepare/ })).toBeVisible();
      expect(sent.at(-1)!.body).toEqual({ posting: "We need a tide keeper." });
    });

    test("a posting comes from another site with the bookmark, and is only filled in", async ({
      page,
      context,
    }) => {
      const sent = await mockApplier(context, []);
      await page.goto("/applier");
      await page.getByRole("button", { name: "More for the tracker" }).click();
      await page.getByRole("menuitem", { name: "Save from LinkedIn or Handshake" }).click();
      const bookmark = page.getByRole("link", { name: "Save to Holt" });
      await expectNoSidewaysScroll(page);
      const address = (await bookmark.getAttribute("href"))!;

      // A made-up site for members, whose policy allows no script, request or form of another.
      const site = "https://members.example/jobs/7";
      await context.route("https://members.example/**", (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          headers: {
            "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'",
            "cross-origin-opener-policy": "same-origin",
          },
          body: `<title>Tide Keeper</title><nav>Menu</nav><main>We need a tide keeper. &lt;b&gt;</main>`,
        }),
      );
      await page.goto(site);
      const opened = context.waitForEvent("page");
      // As the browser itself starts it: a bookmark is not a link of the page. It never "loads".
      await page.goto(address).catch(() => undefined);
      const holt = await opened;
      const text = holt.getByLabel("Text of the posting");
      await expect(text).toHaveValue("Tide Keeper\n\nWe need a tide keeper. <b>");
      await expect(holt.getByLabel("Link to the posting")).toHaveValue(site);
      await expect(holt).toHaveURL(/\/applier$/);
      expect(sent).toEqual([]);
      await holt
        .getByRole("form", { name: "Add a role" })
        .getByRole("button", { name: "Add role" })
        .click();
      await expect(holt.getByText("was added.")).toBeVisible();
      expect(sent).toHaveLength(1);
    });

    test("an edit keeps the last PDF, asks before it is lost, and becomes a version", async ({
      page,
    }) => {
      const sent = await mockApplier(page, [preparedRole(3)]);
      const asked: string[] = [];
      page.on("dialog", (dialog) => {
        asked.push(dialog.message());
        void dialog.dismiss();
      });
      await page.goto("/applier");
      const violations: string[] = [];
      await page.exposeFunction("recordApplierPolicyViolation", (directive: string) => {
        violations.push(directive);
      });
      await page.evaluate(() => {
        const record = Reflect.get(window, "recordApplierPolicyViolation") as (
          directive: string,
        ) => void;
        document.addEventListener("securitypolicyviolation", (event) =>
          record(event.violatedDirective),
        );
      });
      await page.getByRole("link", { name: "Cloud Orchard Technician", exact: true }).click();
      const canvas = page.getByRole("img", { name: "Resume, page 1 of 1" });
      await expect(canvas).toHaveAttribute("data-drawn", "true");
      await expect(page.getByRole("region", { name: "Resume PDF" })).toContainText(
        "Fernhollow Institute of Technology",
      );
      await page.getByRole("tab", { name: "LaTeX" }).click();
      const source = page.getByLabel("LaTeX source of the resume");
      await source.fill("\\documentclass{article}\n\\begin{document}\n\\sektion{Work}");
      await expect(page.getByText("Your changes are not saved yet.")).toBeVisible();

      await page.goBack();
      await expect.poll(() => asked.length).toBe(1);
      await expect(page).toHaveURL(/\/applier\/roles\//);
      await page.getByRole("link", { name: "← All roles" }).click();
      await expect.poll(() => asked.length).toBe(2);
      await expect(source).toHaveValue(/sektion/);

      await page.getByRole("button", { name: "Compile" }).click();
      await expect(page.getByRole("alert")).toContainText("This does not compile (line 3).");
      await expectNoSidewaysScroll(page);
      await page.getByRole("tab", { name: "PDF" }).click();
      await expect(canvas).toBeVisible();
      await page.getByRole("button", { name: "Cover letter", exact: true }).click();
      await page.getByRole("button", { name: "Resume", exact: true }).click();
      await page.getByRole("tab", { name: "LaTeX" }).click();
      await expect(source).toHaveValue(/sektion/);
      await source.fill("\\documentclass{article}\n\\begin{document}\n\\section{Work}");
      await source.press("Control+Enter");
      await expect(page.getByText("Saved as version 2.")).toBeVisible();
      await expect(canvas).toHaveAttribute("data-drawn", "true");
      expect(sent.at(-1)!.body).toMatchObject({ version: 1, part: "resume" });
      await expectNoSidewaysScroll(page);
      await page.goBack();
      await expect(page).toHaveURL(/\/applier$/);
      expect(asked).toHaveLength(2);
      expect(violations).toEqual([]);
    });

    test("a highlighted line is discussed, and its edit accepted as a new version", async ({
      page,
    }) => {
      const shown = preparedRole(3);
      const sent = await mockApplier(page, [shown]);
      await page.goto(`/applier/roles/${shown.id}`);
      await highlight(page, "Rebuilt", "queue");
      const bar = page.getByRole("group", { name: "Highlighted text" });
      await expect(bar).toContainText("“Rebuilt the queue”");
      await expect(bar).toBeInViewport({ ratio: 1 });
      await expectNoSidewaysScroll(page);
      if (width === 390) await expectFits(page);
      await bar.getByRole("button", { name: "Discuss" }).click();

      // The place goes to Holt in the points of the PDF: pdftotext has these words here.
      await expect(page.getByText("About the resume")).toBeVisible();
      const place = sent[0]!.body as Record<"from" | "to", { page: number; x: number; y: number }>;
      expect(sent[0]!.path).toMatch(/versions\/1\/resume\/lines$/);
      expect(place.from.page).toBe(1);
      expect(Math.abs(place.from.x - 63.4)).toBeLessThan(1);
      expect(Math.abs(place.to.x - 141.2)).toBeLessThan(6);
      for (const { y } of [place.from, place.to]) expect(Math.abs(y - 203.6)).toBeLessThan(1);

      const question = page.getByLabel("Your question, or what to change");
      await expect(question).toBeFocused();
      if (width === 390) await expectFits(page);
      await question.fill("Start with the number.");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await expect(page.getByText("Holt is writing an answer…")).toBeVisible();
      expect(sent.at(-1)!.body["selection"]).toEqual({
        kind: "document",
        version: 1,
        part: "resume",
        start: 4,
        end: 4,
        text: "Rebuilt the queue",
      });
      shown.messages.push(structuredClone(SUGGESTED));
      shown.question_run = run({ check: null });
      const card = page.getByRole("region", { name: "Suggested edit of the resume" });
      await expect(card.locator("ins").first()).toBeVisible();
      await expect(card.getByText("After")).toBeVisible();
      await expectNoSidewaysScroll(page);
      if (width === 390) await expectFits(page);
      await card.getByRole("button", { name: "Accept" }).click();
      await expect(card).toContainText("Accepted. It is version 2.");
      expect(sent.at(-1)).toMatchObject({ path: expect.stringMatching(/2\/accept$/), body: {} });
      if (width === 390) await page.getByRole("tab", { name: "Documents" }).click();
      await expect(page.locator(".applier-version select")).toHaveValue("2");
    });

    test("a drag past the end of a line stays on that line", async ({ page }) => {
      const shown = preparedRole(3);
      await mockApplier(page, [shown]);
      await page.goto(`/applier/roles/${shown.id}`);
      const bar = page.getByRole("group", { name: "Highlighted text" });
      for (const beyond of [3, 15]) {
        await highlight(page, "cut missed", "35%", beyond);
        await expect(bar).toContainText("“cut missed launches by 35%.”");
      }
      await highlight(page, "one buffer.", "Undergraduate");
      await expect(bar).toContainText("“one buffer. Undergraduate”");
      // From the first word to the last: the pages stay as wide as they are.
      const width = (await page.locator(".latex-page").boundingBox())!.width;
      await page.locator(".latex-text-layer").selectText();
      await expect(bar).toContainText("“Juniper Marlowe");
      expect((await page.locator(".latex-page").boundingBox())!.width).toBe(width);
      // Pressing elsewhere lets go of it.
      await page.getByRole("heading", { name: "Cloud Orchard Technician" }).click();
      await expect(bar).toHaveCount(0);
    });

    test("a passage of the posting is discussed too", async ({ page }) => {
      const shown = preparedRole(3);
      const sent = await mockApplier(page, [shown]);
      await page.goto(`/applier/roles/${shown.id}`);
      await page.getByRole("tab", { name: "Posting" }).click();
      const posting = page.locator(".applier-posting");
      const before = await posting.boundingBox();
      await posting.selectText();
      // A long passage makes nothing wider.
      await expect(page.getByRole("button", { name: "Discuss" })).toBeVisible();
      expect((await posting.boundingBox())!.width).toBe(before!.width);
      await page.getByRole("button", { name: "Discuss" }).click();
      await expect(page.getByText("About the posting")).toBeVisible();
      await page.getByLabel("Your question, or what to change").fill("What does this mean?");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]!.body["selection"]).toEqual({ kind: "posting", text: shown.posting });
    });

    test("My profile takes a template of the owner's own", async ({ page }) => {
      const sent = await mockApplier(page, []);
      await page.goto("/applier/profile");
      await page.getByRole("button", { name: "Use my own resume template" }).click();
      await page.getByLabel("Choose a .tex file").setInputFiles({
        name: "Quarry (2026).tex",
        mimeType: "text/x-tex",
        buffer: Buffer.from("\\documentclass{article}"),
      });
      await expect(page.getByLabel("Or paste the LaTeX")).toHaveValue("\\documentclass{article}");
      await expectNoSidewaysScroll(page);
      await page.getByRole("button", { name: "Save template" }).click();
      await expect(page.getByText("Quarry -2026-.tex, 1 page")).toBeVisible();
      await expect(page.getByRole("img", { name: "Resume template, page 1 of 1" })).toHaveAttribute(
        "data-drawn",
        "true",
      );
      expect(sent.at(-1)!.path).toBe("/templates/resume");
      await expectNoSidewaysScroll(page);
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
      await expect
        .poll(() => sent.at(-1))
        .toMatchObject({
          path: `/applications/${roleId(4)}/runs`,
          body: { anyway: true },
        });
    });

    test("My profile takes a long text whole and refuses one that is too long", async ({
      page,
    }) => {
      const sent = await mockApplier(page, [], profile({ documents: [] }));
      await page.goto("/applier/profile");
      await page.getByRole("button", { name: "Write Experience" }).click();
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
        const roles = TRACKER();
        await mockApplier(page, roles);
        await page.goto("/applier");
        await expect(page.getByText("Signal Engineer")).toBeVisible();
        await shot("tracker");
        await page.getByRole("button", { name: "Add role" }).click();
        await shot("add-links");
        await page
          .getByLabel("Links to the postings")
          .fill(
            "https://jobs.example/orchard/7\nhttps://www.linkedin.com/jobs/view/7\nhttps://jobs.example/orchard",
          );
        await page.getByRole("button", { name: "Read 3 links" }).click();
        await expect(page.getByText("Holt has gone through the links.")).toBeVisible();
        await shot("add-links-read");
        await page.getByRole("button", { name: "Paste the text" }).click();
        await shot("add-text");
        await page.getByRole("link", { name: /^Add the posting/ }).click();
        await expect(page.getByLabel("Text of the posting")).toBeVisible();
        await shot("role-unread");
        await page.goto("/applier");
        await page.getByLabel("Status of Cloud Orchard Technician").selectOption("applied");
        await shot("tracker-sent");
        await page.getByRole("button", { name: "More for the tracker" }).click();
        await page.getByRole("menuitem", { name: "Save from LinkedIn or Handshake" }).click();
        await shot("save-to-holt");
        await page.getByRole("button", { name: "More for the tracker" }).click();
        await page.getByRole("menuitem", { name: "Change columns" }).click();
        await shot("tracker-columns");
        await page.goto(`/applier/roles/${roleId(3)}`);
        await expect(page.getByText("Check these before you send it")).toBeVisible();
        await expect(page.getByRole("img", { name: "Resume, page 1 of 1" })).toHaveAttribute(
          "data-drawn",
          "true",
        );
        await shot("role");
        for (const tab of ["Fit", "Posting", "Chat"]) {
          await page.getByRole("tab", { name: tab }).click();
          await shot(`role-${tab.toLowerCase()}`);
        }
        const asked = roles.find(({ id }) => id === roleId(3))!;
        asked.messages = [
          {
            id: 1,
            author: "owner",
            text: "Start with the number.",
            created_at: "2026-12-18T10:00:00.000Z",
            selection: {
              kind: "document",
              version: 1,
              part: "resume",
              start: 4,
              end: 4,
              text: "Wind gauge: calibrated a six-cup wind gauge in Python.",
            },
            suggestion: null,
          },
          structuredClone(SUGGESTED),
        ];
        await page.goto(`/applier/roles/${roleId(3)}`);
        await highlight(page, "Rebuilt", "queue");
        await page.screenshot({
          path: join(directory, `highlight-${width}-${colorScheme}.png`),
        });
        await page.getByRole("button", { name: "Discuss" }).click();
        await expect(page.getByText("About the resume", { exact: true })).toBeVisible();
        await shot("discuss");
        await page.goto("/applier/profile");
        await expect(page.getByText("about-me.md")).toBeVisible();
        await shot("profile");
        await page.getByRole("button", { name: "Edit projects.md" }).click();
        await shot("profile-edit");
      });
    }
  }
}
