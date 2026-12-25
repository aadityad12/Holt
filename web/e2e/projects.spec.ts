import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectFits } from "./fits.js";

const ID = "holt-0123abcd";
const PROJECT = "project-0123abcd";
const COPY = "copy-89abcdef";
const STARTED = new Date(Date.now() - 83_000).toISOString();
const CHOICE = { provider: "claude-chat", model: "sonnet", effort: "high" } as const;
const HOSTILE = '<img src="/test-image" onerror="window.hostile = true">';

const session = (id: string, more: Record<string, unknown>) => ({
  id,
  key: null,
  slug: null,
  repo: null,
  title: "A chat",
  mode: "draft",
  kind: "chat",
  ...CHOICE,
  status: "running",
  tmux_name: id,
  started_at: STARTED,
  agent_started_at: STARTED,
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
  ...more,
});

/** Two projects, one with a running chat, a waiting one, and a copy with unsaved work. */
async function mockProjects(page: Page, hostile: boolean) {
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  const project = {
    id: PROJECT,
    name: hostile ? `${HOSTILE}${"x".repeat(80 - HOSTILE.length)}` : "withastro/starlight",
    repo: "withastro/starlight",
    dir: "/srv/agent/oss-contrib/withastro__starlight",
    created_at: STARTED,
  };
  let projects = [
    { ...project, id: "project-4567abcd", name: "Garden notes", repo: null as string | null },
    project,
  ];
  const ref = () => ({ id: PROJECT, name: projects.at(-1)!.name, repo: project.repo });
  const title = hostile ? `${HOSTILE} ${"y".repeat(90)}` : "Fix the sidebar on small screens";
  let copies = [
    {
      id: COPY,
      created_at: STARTED,
      state: "unsaved",
      branch: "holt/copy-89abcdef",
      session_id: ID,
      in_use: false,
    },
  ];
  const changed = hostile ? `docs/${HOSTILE}${"z".repeat(180)}.md` : "docs/search.md";
  const works = (id: string, name: string, more: Record<string, unknown>) => ({
    session_id: id,
    title: name,
    goal: null,
    state: "working",
    branch: "holt/copy-89abcdef",
    files: [changed, "src/search.ts"],
    file_count: 9,
    shared_files: [changed],
    ...more,
  });
  const board = {
    chats: [
      works("holt-aaaaaaaa", "Update the search docs", { goal: hostile ? title : null }),
      works("holt-bbbbbbbb", title, { state: "waiting", files: [changed], file_count: 1 }),
    ],
    messages_on: true,
    message_count: 2,
    with_messages: { pairs: 3, same_file: 1 },
    without_messages: { pairs: 0, same_file: 0 },
  };
  let started = false;
  const sessions = () => [
    session("holt-aaaaaaaa", { title: "Update the search docs", project: ref() }),
    session("holt-bbbbbbbb", { title: "Choose a test runner", status: "waiting", project: ref() }),
    session("holt-cccccccc", { title: "Plan a balcony garden", project: null }),
    session(ID, {
      title,
      project: ref(),
      separate_copy: true,
      ...(started ? {} : { status: "ended", ended_at: STARTED, end_reason: "stopped" }),
    }),
  ];
  await page.route("**/api/chat/models", (route) =>
    route.fulfill({
      json: {
        last_choice: CHOICE,
        providers: [
          {
            provider: CHOICE.provider,
            label: "Claude Code",
            source: "config",
            default_model: CHOICE.model,
            default_effort: null,
            models: [{ id: "sonnet", display_name: "Sonnet", supported_efforts: ["low", "high"] }],
          },
        ],
      },
    }),
  );
  await page.route(/\/api\/projects/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      const json = path.endsWith("/board")
        ? board
        : path.endsWith("/copies")
          ? { copies }
          : { projects };
      await route.fulfill({ json });
      return;
    }
    const body = request.postDataJSON() as Record<string, unknown>;
    posted.push({ path, body });
    if (path.endsWith("/delete")) {
      if (body["confirm_unsaved"] !== true) {
        await route.fulfill({
          status: 409,
          json: { error: "This copy holds uncommitted changes.", unsaved: true },
        });
        return;
      }
      copies = [];
      await route.fulfill({ json: { ok: true } });
      return;
    }
    if (request.method() === "PATCH") {
      const renamed = { ...project, name: String(body["name"]) };
      projects = [projects[0]!, renamed];
      await route.fulfill({ json: { project: renamed } });
      return;
    }
    const added = { ...project, id: "project-eeeeeeee", name: "org/added", repo: "org/added" };
    projects = [projects[0]!, added, projects.at(-1)!];
    await route.fulfill({ status: 201, json: { project: added } });
  });
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      posted.push({
        path: "/api/sessions",
        body: route.request().postDataJSON() as Record<string, unknown>,
      });
      started = true;
      await route.fulfill({ status: 201, json: { session: sessions().at(-1) } });
      return;
    }
    await route.fulfill({ json: { sessions: sessions(), providers: [], max_sessions: 5 } });
  });
  await page.route("**/api/sessions/*", (route) =>
    route.fulfill({
      json: {
        session: sessions().find(({ id }) => route.request().url().endsWith(id)),
      },
    }),
  );
  await page.routeWebSocket("**/ws/chat/*", (socket) =>
    socket.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: (["in", "out"] as const).map((direction, i) => ({
          session_id: ID,
          seq: i + 1,
          ts: STARTED,
          type: "chat_message",
          event: {
            type: "chat_message",
            direction,
            session_id: "holt-aaaaaaaa",
            title: hostile ? title : "Update the search docs",
            text: `I change ${changed} now.`,
          },
        })),
        status: "idle",
        queued_count: 0,
      }),
    ),
  );
  return posted;
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("works through a project with hostile names by keyboard at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const posted = await mockProjects(page, true);
  const enter = async (name: string, role: "button" | "link" = "button") => {
    await page.getByRole("main").getByRole(role, { name, exact: true }).focus();
    await page.keyboard.press("Enter");
  };

  await page.goto("/work");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(
    ["Waiting for you", "No project", "Recent sessions", "Projects"].flatMap((name) =>
      name === "No project" ? [/^<img src=/, name] : [name],
    ),
  );
  await expectNoHorizontalScroll(page);

  await page
    .getByRole("link", { name: /^<img src=/ })
    .first()
    .focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT}$`));
  await expect(page.getByRole("heading", { level: 1 })).toContainText(HOSTILE);
  const board = page.getByRole("region", { name: "Who works on what" });
  await expect(board.getByRole("listitem").filter({ hasText: "Waiting for you" })).toContainText(
    `Another chat changed this file too: docs/${HOSTILE}`,
  );
  await expectNoHorizontalScroll(page);
  await expectFits(page);

  // The unsaved copy goes only after a second answer.
  await page.locator(".item-row-toggle").focus();
  await page.keyboard.press("Enter");
  await enter("Delete copy");
  await expect(page.getByRole("alert")).toHaveText("This copy holds uncommitted changes.");
  await expectNoHorizontalScroll(page);
  await enter("Delete it and the unsaved work");
  await expect(page.getByRole("heading", { name: "Separate copies" })).toHaveCount(0);
  expect(posted.map(({ body }) => body)).toEqual([{}, { confirm_unsaved: true }]);

  await page.locator(".project-settings > summary").focus();
  await page.keyboard.press("Enter");
  await expectNoHorizontalScroll(page);
  await page.getByRole("textbox", { name: "Name" }).fill(`Renamed ${HOSTILE}`);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Renamed ${HOSTILE}`);

  await enter("New chat", "link");
  const choice = page.getByRole("combobox", { name: "Project" });
  await expect(choice).toHaveValue(PROJECT);
  await expect(page.getByText(/will work in a separate copy/)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await choice.selectOption("new");
  const repository = page.getByRole("textbox", { name: "Repository" });
  await expect(repository).toBeFocused();
  await expectNoHorizontalScroll(page);
  await repository.fill("https://github.com/org/added");
  await page.keyboard.press("Enter");
  await expect(choice).toHaveValue("project-eeeeeeee");
  await choice.selectOption(PROJECT);
  await page.getByRole("textbox", { name: "Message" }).fill("Look at this");
  await enter("Send");
  await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  expect(posted.at(-1)!.body).toMatchObject({ source: "general", project_id: PROJECT });
  await expect(page.getByText("Working in a separate copy")).toBeVisible();
  await expect(page.locator(`.chat-header a[href="/projects/${PROJECT}"]`)).toBeVisible();
  const messages = page.locator(".other-chat");
  await expect(messages).toHaveCount(2);
  await expect(messages.first()).toContainText(`Message from another chat: ${HOSTILE}`);
  await expect(messages.first().getByRole("link")).toHaveAttribute(
    "href",
    "/work/holt-aaaaaaaa/chat",
  );
  await expectNoHorizontalScroll(page);
  await expectFits(page);

  await expect(page.locator("img[src='/test-image']")).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.has(window, "hostile"))).toBe(false);
});

if (process.env["HOLT_PROJECT_SCREENSHOTS"]) {
  const directory = process.env["HOLT_PROJECT_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures projects at ${width} in ${colorScheme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await mockProjects(page, false);
        mkdirSync(directory, { recursive: true });
        const shot = async (name: string) => {
          await expectNoHorizontalScroll(page);
          // All of it in one view, so the fixed bars stay at the edges.
          const height = await page.evaluate(() => document.documentElement.scrollHeight);
          await page.setViewportSize({ width, height });
          await page.screenshot({ path: join(directory, `${name}-${width}-${colorScheme}.png`) });
          await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        };
        await page.goto("/work");
        await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
        await shot("work");
        await page.goto(`/projects/${PROJECT}`);
        await page.locator(".item-row-toggle").click();
        await page.getByRole("button", { name: "Delete copy" }).click();
        await expect(page.getByRole("alert")).toBeVisible();
        await page.locator(".project-settings > summary").click();
        await shot("project");
        await page.goto(`/new?project=${PROJECT}`);
        await expect(page.getByText(/will work in a separate copy/)).toBeVisible();
        await shot("new-chat");
        await page.getByRole("combobox", { name: "Project" }).selectOption("new");
        await shot("new-project");
        await page.goto(`/work/${ID}/chat`);
        await expect(page.getByText("Working in a separate copy")).toBeVisible();
        await shot("chat");
      });
    }
  }
}
