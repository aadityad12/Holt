import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const ID = "holt-0123abcd";
const OTHER_ID = "holt-0123abce";
const THIRD_ID = "holt-0123abcf";
const FOURTEEN_MIN_AGO = new Date(Date.now() - 14 * 60_000).toISOString();
const START = new Date(Date.now() - 20 * 60_000).toISOString();
const CHOICE = { provider: "claude", model: "sonnet", effort: null } as const;
const PROVIDERS = [
  {
    provider: "claude",
    label: "Claude",
    source: "config",
    default_model: "sonnet",
    default_effort: null,
    models: [{ id: "sonnet", display_name: "Sonnet 5.5", supported_efforts: ["low", "high"] }],
  },
];

interface WorkItem {
  id: string;
  command: string;
  started_at: string;
  line: string | null;
  progress: { done: number; total: number } | null;
  checked: boolean;
}

async function mockRunningWork(page: Page, initialWork: WorkItem[]) {
  let work = initialWork;
  let status = "running";
  let socket: WebSocketRoute | undefined;
  const stoppedWork: string[] = [];
  const sentMessages: string[] = [];
  const events: { type: string; [key: string]: unknown }[] = [
    { type: "user_message", text: "Start the build and tell me when it is running." },
    {
      type: "assistant_text",
      text: "The build is running in the background. You can keep asking me things while it works.",
      model: "sonnet",
      provider: "claude",
    },
    { type: "result", duration: 8000, turns: 1, model: "sonnet", provider: "claude" },
  ];

  const mainSession = () => ({
    id: ID,
    key: "duckdb/duckdb#30326",
    slug: "duckdb__duckdb__30326",
    repo: "duckdb/duckdb",
    title: "Make DuckDB's least() and greatest() pick the right value",
    mode: "draft",
    kind: "chat",
    ...CHOICE,
    permission: "edit",
    status,
    tmux_name: ID,
    started_at: START,
    agent_started_at: START,
    ended_at: status === "running" ? null : new Date().toISOString(),
    exit_code: null,
    end_reason: status === "running" ? null : "stopped",
    started_by: "owner",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 1,
    work,
  });

  const extraSessions = [
    {
      ...mainSession(),
      id: OTHER_ID,
      key: null,
      slug: null,
      repo: null,
      title: "Plan the week around the exam",
      status: "ended",
      ended_at: START,
      work: [],
    },
    {
      ...mainSession(),
      id: THIRD_ID,
      key: null,
      slug: null,
      repo: null,
      title: "Explain how WAL mode works",
      status: "ended",
      ended_at: START,
      work: [],
    },
  ];

  await page.route("**/api/chat/models", (route) =>
    route.fulfill({ json: { last_choice: CHOICE, providers: PROVIDERS } }),
  );
  await page.route("**/api/scout/item/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/sessions", (route) =>
    route.fulfill({
      json: {
        max_sessions: 4,
        providers: [],
        sessions: [mainSession(), ...extraSessions],
      },
    }),
  );
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({ json: { session: mainSession() } }),
  );
  await page.route(`**/api/sessions/${ID}/changes`, (route) =>
    route.fulfill({ json: { files: [], scope: "all", base: "HEAD" } }),
  );
  await page.route(`**/api/sessions/${ID}/work/*/stop`, async (route) => {
    const match = /\/work\/([^/]+)\/stop$/.exec(route.request().url());
    const workId = match?.[1] ?? "";
    stoppedWork.push(workId);
    work = work.filter((item) => item.id !== workId);
    await route.fulfill({ json: { session: mainSession() } });
  });
  await page.route(`**/api/sessions/${ID}/stop`, async (route) => {
    status = "ended";
    work = [];
    await route.fulfill({ json: { session: mainSession() } });
  });
  await page.routeWebSocket("**/ws/chat/*", (route) => {
    socket = route;
    route.onMessage((raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; text?: string };
        if (msg.type === "user_message" && typeof msg.text === "string") {
          sentMessages.push(msg.text);
          events.push({ type: "user_message", text: msg.text });
          route.send(
            JSON.stringify({
              type: "event",
              event: {
                session_id: ID,
                seq: events.length,
                ts: new Date().toISOString(),
                type: "user_message",
                event: { type: "user_message", text: msg.text },
              },
            }),
          );
        }
      } catch {
        // ignore non-json
      }
    });
    route.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: events.map((event, index) => ({
          session_id: ID,
          seq: index + 1,
          ts: START,
          type: event.type,
          event,
        })),
        status: status === "running" ? "idle" : "ended",
        queued_count: 0,
        model_state: { active: CHOICE, pending: null, providers: PROVIDERS },
        permission: { permission: "edit", next_turn: false },
      }),
    );
  });

  return {
    stoppedWork,
    sentMessages,
    setWork(next: WorkItem[]) {
      work = next;
    },
    pushNote(text: string) {
      events.push({ type: "note", text });
      socket?.send(
        JSON.stringify({
          type: "event",
          event: {
            session_id: ID,
            seq: events.length,
            ts: new Date().toISOString(),
            type: "note",
            event: { type: "note", text },
          },
        }),
      );
    },
  };
}

async function setTheme(page: Page, theme: "dark" | "light") {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((value) => {
    localStorage.setItem("holt.theme", value);
    document.documentElement.setAttribute("data-theme", value);
  }, theme);
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("shows running work across desktop and 390px, light and dark, reload, stop and end", async ({
  page,
}) => {
  const shotDir = process.env["HOLT_RUNNING_WORK_SCREENSHOTS"];
  if (shotDir) mkdirSync(shotDir, { recursive: true });

  const build: WorkItem = {
    id: "41-410",
    command: "make release",
    started_at: FOURTEEN_MIN_AGO,
    line: "[182/289] Building CXX object src/function/scalar/least.cpp.o",
    progress: { done: 182, total: 289 },
    checked: true,
  };

  const mock = await mockRunningWork(page, [build]);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/work/${ID}/chat`);
  await setTheme(page, "dark");

  // Header shows spinner + "Running: make release · 14 min" instead of "Ready".
  const headerSub = page.locator(".chat-header-sub");
  await expect(headerSub).toContainText("Running: make release · 14 min");
  await expect(headerSub).not.toContainText("Ready");
  await expect(
    page.getByText(
      "The build is running in the background. You can keep asking me things while it works.",
    ),
  ).toBeVisible();

  // The list of chats beside it shows the spinner on this one. A repository chat has Scout's list.
  const navActive = page.locator('.scout-chat[aria-current="page"]');
  await expect(navActive.locator(".work-spinner")).toBeVisible();

  // Strip above composer shows command, time, Stop, progress bar, latest line, "182 of 289".
  const strip = page.getByTestId("running-work-item");
  await expect(strip).toContainText("make release");
  await expect(strip).toContainText("14 min");
  await expect(strip).toContainText("Building CXX object src/function/scalar/least.cpp.o");
  await expect(strip).toContainText("182 of 289");
  await expect(strip.getByRole("progressbar")).toBeVisible();
  await expectNoHorizontalScroll(page);

  if (shotDir) {
    // Close briefing drawer to match the mockup composition cleanly.
    const closeBriefing = page.getByRole("button", { name: "Close briefing" });
    if (await closeBriefing.isVisible()) await closeBriefing.click();
    await page.screenshot({ path: join(shotDir, "chat-1280-dark.png") });
    await setTheme(page, "light");
    await page.screenshot({ path: join(shotDir, "chat-1280-light.png") });
    await setTheme(page, "dark");
  }

  // Mobile 390px: fresh open so mobile defaults apply; verify no overflow or header overlap.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/work/${ID}/chat`);
  await setTheme(page, "dark");
  await expect(page.getByTestId("running-work-item")).toBeVisible();
  await expectNoHorizontalScroll(page);
  const headerOverlap = await page.evaluate(() => {
    const title = document.querySelector(".chat-header-title")?.getBoundingClientRect();
    const state = document.querySelector(".chat-state--work")?.getBoundingClientRect();
    if (!title || !state) return true;
    return state.right > title.right + 1;
  });
  expect(headerOverlap).toBe(false);
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, "chat-390-dark.png") });
    await setTheme(page, "light");
    await page.screenshot({ path: join(shotDir, "chat-390-light.png") });
    await setTheme(page, "dark");
  }

  // Reduced motion stops the spinner animation.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const animation = await page
    .locator(".chat-header-sub .work-spinner")
    .evaluate((el) => getComputedStyle(el).animationName);
  expect(animation).toBe("none");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  // Owner can still send messages while the build runs.
  await page.setViewportSize({ width: 1280, height: 800 });
  const input = page.getByRole("textbox", { name: "Message" });
  await input.fill("What else changed in least.cpp?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("What else changed in least.cpp?")).toBeVisible();
  expect(mock.sentMessages).toEqual(["What else changed in least.cpp?"]);

  // Reloading keeps showing the running work.
  await page.reload();
  await setTheme(page, "dark");
  await expect(page.getByTestId("running-work-item")).toContainText("make release");

  // Work list shows a mark that a command is running.
  await page.goto("/work");
  await setTheme(page, "dark");
  await expect(page.locator(".session-state--work")).toContainText("Running: make release");
  await expectNoHorizontalScroll(page);
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, "work-1280-dark.png") });
    await setTheme(page, "light");
    await page.screenshot({ path: join(shotDir, "work-1280-light.png") });
    await setTheme(page, "dark");
  }

  // Back to chat: multiple commands + hostile text rendered safely as text only + Stop confirm.
  const hostile = '<img src=x onerror="window.__xss=1">';
  mock.setWork([
    build,
    {
      id: "42-420",
      command: hostile,
      started_at: FOURTEEN_MIN_AGO,
      line: hostile,
      progress: null,
      checked: true,
    },
  ]);
  await page.goto(`/work/${ID}/chat`);
  await setTheme(page, "dark");
  const strips = page.getByTestId("running-work-item");
  await expect(strips).toHaveCount(2);
  await expect(strips.nth(1).getByRole("progressbar")).toHaveCount(0);
  await expect(strips.nth(1)).toContainText(hostile);
  expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();
  expect(await page.locator("img").count()).toBe(0);

  // Stop requires confirmation and removes the stopped command.
  await strips.nth(1).getByRole("button", { name: "Stop" }).click();
  await expect(strips.nth(1)).toContainText("Stop this running command?");
  await strips.nth(1).getByRole("button", { name: "Stop command" }).click();
  await expect(strips).toHaveCount(1);
  expect(mock.stoppedWork).toEqual(["42-420"]);

  // Stop session menu item warns that stopping this chat also ends the running command.
  await page.getByRole("button", { name: "Session menu" }).click();
  await page.getByRole("menuitem", { name: "Stop session" }).click();
  await expect(page.getByText("Stopping this chat also ends the running command.")).toBeVisible();
  await page.getByRole("button", { name: "Keep running" }).click();
  await page.keyboard.press("Escape");

  // Once the build ends, the strip disappears, header returns to Ready, and the chat shows the note.
  mock.setWork([]);
  mock.pushNote('"make release" ended after 42 min');
  await page.reload();
  await setTheme(page, "dark");
  await expect(page.getByTestId("running-work-item")).toHaveCount(0);
  await expect(page.locator(".chat-header-sub")).toContainText("Ready");
  await expect(page.getByRole("note")).toContainText("make release ended after 42 min");
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, "ended-1280-dark.png") });
  }
});
