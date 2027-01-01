/** What a phone needs of each page: nothing past the edge, targets a finger can hit, fields that
 * do not zoom, the main action above the keyboard, and a back gesture that closes what is open. */
import { expect, test, type Page } from "@playwright/test";
import { expectFits } from "./fits.js";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const ID = "holt-0123abcd";
const TIMESTAMP = new Date(Date.now() - 83_000).toISOString();
const CHOICE = { provider: "codex-chat", model: "astra", effort: "medium" } as const;
const KEYBOARD = { width: 360, height: 450 };

const SESSION = {
  id: ID,
  key: "a-long-owner-name/a-long-repository#1234",
  slug: "a-long-owner-name__a-long-repository__1234",
  repo: "a-long-owner-name/a-long-repository",
  title: null,
  mode: "draft",
  kind: "chat",
  ...CHOICE,
  permission: "edit",
  status: "running",
  tmux_name: ID,
  started_at: TIMESTAMP,
  agent_started_at: TIMESTAMP,
  ended_at: null,
  exit_code: null,
  end_reason: null,
  started_by: "owner",
  unattended_since: null,
  own_changed: false,
  own_changed_at: null,
  own_banner: null,
  viewers: 0,
};

const MODELS = {
  last_choice: CHOICE,
  providers: [
    {
      provider: CHOICE.provider,
      label: "Codex",
      source: "config",
      default_model: CHOICE.model,
      default_effort: null,
      models: [
        {
          id: CHOICE.model,
          display_name: "GPT-6.3 Astra",
          supported_efforts: ["low", "medium", "high"],
        },
      ],
    },
  ],
};

const APPROVAL = {
  id: "apr_0123456789abcdef01234567",
  session_id: ID,
  source: "chat",
  tool: "Bash",
  summary: "pnpm test",
  command: "pnpm test",
  guard_warning: false,
  // The card has all of its buttons then.
  full_runs: true,
  status: "pending",
  created_at: TIMESTAMP,
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  decided_at: null,
  decision_message: null,
};

async function mockChat(page: Page) {
  await page.route("**/api/chat/models", (route) => route.fulfill({ json: MODELS }));
  await page.route("**/api/sessions", (route) =>
    route.fulfill({ json: { sessions: [SESSION], providers: [], max_sessions: 3 } }),
  );
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({ json: { session: SESSION } }),
  );
  await page.route(`**/api/sessions/${ID}/changes*`, (route) =>
    route.fulfill({ json: { files: [] } }),
  );
  await page.routeWebSocket("**/ws/chat/*", (socket) => {
    const step = (id: string) => [
      { type: "tool_use", id, name: "Read", input_summary: '{"file_path":"/w/src/a.ts"}' },
      { type: "tool_result", id, ok: true, output_summary: "ok" },
    ];
    const events = [
      { type: "user_message", text: "Look into it" },
      ...step("one"),
      ...step("two"),
      {
        type: "assistant_text",
        text: `${"Some words to read. ".repeat(60)}\n\n\`${"x".repeat(200)}\``,
      },
      ...step("three"),
      {
        type: "permission_request",
        id: "ask",
        approval_id: APPROVAL.id,
        tool: "Bash",
        input_summary: "pnpm test",
      },
    ];
    socket.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: events.map((event, index) => ({
          session_id: ID,
          seq: index + 1,
          ts: TIMESTAMP,
          type: event.type,
          event,
        })),
        approvals: [APPROVAL],
        status: "waiting",
        queued_count: 1,
      }),
    );
  });
}

/** Android's back gesture and Escape ask a page to close what is open in the same way. The key
 * itself is kept from the page, so that only that request is left. */
async function goBack(page: Page) {
  await page.evaluate(() =>
    window.addEventListener("keydown", (event) => event.stopImmediatePropagation(), {
      capture: true,
      once: true,
    }),
  );
  await page.keyboard.press("Escape");
}

for (const width of [390, 360]) {
  test(`a chat fits ${width}px, with its title, its request and its controls whole`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 740 });
    await mockChat(page);
    await page.goto(`/work/${ID}/chat`);
    await expect(page.getByRole("button", { name: "Approve once" })).toBeInViewport({ ratio: 1 });
    for (const name of ["Allow and stop asking", "Deny", "Deny with message"])
      await expect(page.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("1 queued")).toBeVisible();
    await expectFits(page);
    const cut = await page
      .locator(".model-picker-trigger-text")
      .evaluateAll((texts) => texts.filter((text) => text.scrollWidth > text.clientWidth).length);
    expect(cut).toBe(0);
    const title = await page.getByRole("heading", { level: 1 }).boundingBox();
    expect(title!.width).toBeGreaterThan(width * 0.4);

    // With the keyboard open the bar gives its room to the conversation.
    const bar = page.getByRole("group", { name: "View" });
    await expect(bar).toBeVisible();
    await page.setViewportSize({ width, height: KEYBOARD.height });
    await expect(bar).toBeHidden();
    await expect(page.getByRole("button", { name: "Queue", exact: true })).toBeInViewport({
      ratio: 1,
    });
    await expect(page.getByRole("button", { name: "Deny", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });
}

test("the back gesture closes the sheets of a chat and leaves the chat open", async ({ page }) => {
  await mockChat(page);
  await page.goto("/picks");
  await page.getByRole("link", { name: /^Chats/ }).tap();
  await expect(page.getByRole("heading", { level: 1, name: "Chats" })).toBeVisible();
  await expectFits(page);
  await page.getByRole("main").getByRole("listitem").getByRole("link").first().tap();
  await expect(page.getByRole("button", { name: "Approve once" })).toBeVisible();

  const open: [string | RegExp, () => Promise<void>, ReturnType<Page["locator"]>][] = [
    [
      "model",
      () => page.getByRole("button", { name: /^Choose model/ }).tap(),
      page.getByRole("listbox"),
    ],
    [
      "menu",
      () => page.getByRole("button", { name: "Session menu" }).tap(),
      page.getByRole("menu"),
    ],
    [
      "issue",
      () => page.getByRole("button", { name: /^Issue/ }).tap(),
      page.getByRole("region", { name: "Issue" }),
    ],
  ];
  for (const [name, tap, sheet] of open) {
    await tap();
    await expect(sheet, String(name)).toBeVisible();
    await expectFits(page);
    await goBack(page);
    await expect(sheet, String(name)).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  }
});

test("the back gesture closes the sheets of the bar", async ({ page }) => {
  await mockChat(page);
  await page.goto("/new");
  for (const [button, sheet] of [
    [/^Chat/, "Chats"],
    ["More", "More apps and system"],
  ] as const) {
    await page.getByRole("button", { name: button }).tap();
    const group = page.getByRole("dialog", { name: sheet });
    await expect(group).toBeVisible();
    await expectFits(page);
    await goBack(page);
    await expect(group).toHaveCount(0);
    await expect(page).toHaveURL(/\/new$/);
  }
});

test("the search finds a chat, with the field still and the result above the keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockChat(page);
  await page.goto("/new");
  await page.getByRole("button", { name: "Search and commands" }).tap();
  const search = page.getByRole("dialog", { name: "Search and commands" });
  await expectFits(page);
  const field = search.getByRole("searchbox");
  await field.tap();
  const top = (await field.boundingBox())!.y;
  await field.fill("missing chat");
  await expect(page.getByText("No matches.")).toBeVisible();
  expect((await field.boundingBox())!.y).toBe(top);
  await page.setViewportSize(KEYBOARD);
  await expectFits(page);
  await field.fill("long-repository");
  const result = search.getByRole("option").getByRole("button").first();
  await expect(result).toBeInViewport({ ratio: 1 });
  await result.tap();
  await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
});

test("a new chat is sent from above the keyboard at 360px", async ({ page }) => {
  await page.setViewportSize({ width: KEYBOARD.width, height: 740 });
  await mockChat(page);
  await page.goto("/new");
  const send = page.getByRole("button", { name: "Send" });
  await expect(page.getByRole("button", { name: "Choose model" })).toBeVisible();
  await expectFits(page);
  await page.setViewportSize(KEYBOARD);
  await page.getByRole("textbox", { name: "Message" }).fill("Plan a small balcony garden");
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("navigation", { name: "Primary" })).toBeHidden();
});

const PICKS = Array.from({ length: 12 }, (_, index) => ({
  key: `a-long-owner-name/a-long-repository#${index + 1}`,
  slug: `a-long-owner-name__a-long-repository__${index + 1}`,
  headline: `Pick ${index + 1}: Tables without rows make the export stop half way`,
  repo: "a-long-owner-name/a-long-repository",
  status: "suggested",
  mode: "pair",
  difficulty: "Medium",
  time_estimate: "2 to 3 hours",
}));

async function mockPicks(page: Page) {
  await page.route("**/api/scout", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      json: {
        ...(await response.json()),
        enabled_actions: ["later", "skip", "pair"],
        inbox: [{ id: "ready", label: "Ready", items: PICKS }],
      },
    });
  });
  await page.route("**/api/scout/availability", (route) => route.fulfill({ json: { items: [] } }));
  await page.route("**/api/scout/item/*", (route) =>
    route.fulfill({
      json: {
        item: { ...PICKS[8], briefing: { summary: "Some words to read. ".repeat(120) } },
        sync: { last_ok_at: TIMESTAMP, last_error: null, commit: null, schema: "ok" },
      },
    }),
  );
  await page.route("**/api/sessions", (route) =>
    route.fulfill({
      json: {
        sessions: [],
        providers: [
          {
            name: "claude",
            supports_read_only: true,
            problems: [],
            chat: true,
            modes: ["draft", "pair", "own"],
          },
        ],
        max_sessions: 3,
      },
    }),
  );
}

for (const width of [390, 360]) {
  test(`a pick is read on a page of its own at ${width}px, and back leads to its place in the list`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 740 });
    await mockPicks(page);
    await page.goto("/picks");
    const row = page.getByRole("button", { name: /^Pick 9/ });
    await row.scrollIntoViewIfNeeded();
    await expectFits(page);
    const place = await row.boundingBox();

    for (const back of ["gesture", "button"]) {
      await row.tap();
      await expect(page.getByRole("heading", { level: 2, name: /^Pick 9/ })).toBeVisible();
      await expect(page.getByText("Some words to read.").first()).toBeVisible();
      await expect(row).toBeHidden();
      await expectFits(page);
      // Decided under the thumb, on one line, however long the briefing is.
      const decide = ["Work on it with me", "Later (3 days)", "Skip"].map((name) =>
        page.getByRole("button", { name, exact: true }),
      );
      const tops = new Set<number>();
      for (const button of decide) {
        await expect(button).toBeInViewport({ ratio: 1 });
        tops.add((await button.boundingBox())!.y);
      }
      expect(tops.size).toBe(1);

      if (back === "gesture") await page.goBack();
      else await page.getByRole("button", { name: "Picks", exact: true }).tap();
      await expect(row).toBeVisible();
      await expect(page).toHaveURL(/\/picks$/);
      expect(await row.boundingBox()).toEqual(place);
    }
  });
}

test("changes are read and stepped through at 360px, and back leads to the chat once", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockChat(page);
  const files = ["src/first.ts", "src/second.ts"].map((path, index) => ({
    id: String(index).repeat(64),
    version: "b".repeat(64),
    path,
    old_path: null,
    status: "M",
    added: 1,
    removed: 1,
    binary: false,
    link: false,
    submodule: false,
  }));
  await page.route(`**/api/sessions/${ID}/changes*`, (route) =>
    route.fulfill({
      json: new URL(route.request().url()).searchParams.has("file")
        ? {
            state: "ok",
            version: "b".repeat(64),
            patch: "@@ -8,3 +18,3 @@\n same\n-before\n+after\n end\n",
            text: null,
          }
        : { state: "ok", files },
    }),
  );
  await page.goto("/picks");
  await page.goto(`/work/${ID}/chat`);
  await page.getByRole("button", { name: "Code 2 changed files" }).tap();
  // The agent waits, so the code opens on all that changed. Every control is in reach.
  for (const control of await page.locator(".changes-toolbar").locator("select, button").all()) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await expect(page.getByText("after").first()).toBeVisible();
  await expectFits(page);
  const numbers = page.locator(".changes-code").first().locator(".changes-number");
  await expect(numbers.filter({ visible: true })).toHaveText(["", "18", "9", "19", "20"]);

  const next = page.getByRole("button", { name: "Next file" });
  await expect(next).toBeInViewport({ ratio: 1 });
  const more = page.getByRole("button", { name: "More for these changes" });
  await more.tap();
  await expect(page.getByRole("button", { name: "Everything that changed" })).toBeInViewport({
    ratio: 1,
  });
  await page.getByRole("button", { name: "Collapse all" }).tap();
  await expect(page.locator(".changes-code")).toHaveCount(0);
  await more.tap();
  await page.getByRole("button", { name: "Expand all" }).tap();
  await expect(page.locator(".changes-code")).toHaveCount(2);

  await page.getByRole("button", { name: /^Chat/ }).tap();
  await expect(page.getByRole("button", { name: "Approve once" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/picks$/);
});

test("publishing stays in reach at 360px, and closing the sheet keeps what was written", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await mockChat(page);
  await page.route("**/api/publish/preview*", (route) =>
    route.fulfill({
      json: {
        session_id: ID,
        key: SESSION.key,
        repo: SESSION.repo,
        mode: "draft",
        branch: "fix/empty-tables",
        base_branch: "main",
        head: "a".repeat(40),
        clone_path: "/srv/agent/oss-contrib/repository",
        ready: true,
        blockers: [],
        commits: ["abc1234 Keep going when a table has no rows"],
        authors: ["Sam <sam@example.com>"],
        diff_stat: " src/export.ts | 80 +++",
        diff: `diff --git a/src/export.ts b/src/export.ts\n${"+const line = 1;\n".repeat(80)}`,
        diff_truncated: false,
        title: "Keep going when a table has no rows",
        body: "Fixes the export.",
        base: "main",
        pr_facts: [],
        requires_attestation: true,
        disclosure: null,
        disclosure_note: null,
        commands: Array.from(
          { length: 12 },
          (_, index) => `gh step ${index} ${"word ".repeat(12)}`,
        ),
      },
    }),
  );
  await page.route("**/api/publish/check-text", (route) =>
    route.fulfill({ json: { ok: true, problems: [] } }),
  );
  await page.goto(`/work/${ID}/chat`);
  const open = async () => {
    await page.getByRole("button", { name: "Session menu" }).tap();
    await page.getByRole("menuitem", { name: "Publish…" }).tap();
  };
  await open();
  const sheet = page.getByRole("dialog", { name: "Publish" });
  const go = sheet.getByRole("button", { name: "Review and publish" });
  await expect(go).toBeInViewport({ ratio: 1 });
  await expectFits(page);

  await sheet.getByLabel("Title").fill("My own title");
  await goBack(page);
  await expect(sheet).toHaveCount(0);
  await open();
  await expect(sheet.getByLabel("Title")).toHaveValue("My own title");

  // At the end of the diff both the way out and the way on are still there.
  await sheet.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect(sheet.getByRole("button", { name: "Close publish" })).toBeInViewport({ ratio: 1 });
  await expect(go).toBeInViewport({ ratio: 1 });

  await sheet.getByLabel("I wrote this text myself").check();
  await go.tap();
  await expect(sheet.getByRole("button", { name: "Publish now" })).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole("button", { name: "Back" })).toBeInViewport({ ratio: 1 });
});

for (const path of ["/work", "/dashboard", "/usage", "/arena", "/arena/setups/new", "/history"]) {
  test(`${path} fits 360px`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await mockChat(page);
    const command = "node ./scripts/build-everything.mjs --all";
    await page.route("**/api/sessions", (route) =>
      route.fulfill({
        json: {
          sessions: [
            {
              ...SESSION,
              title: "Rebuild the regional tiles",
              work: [
                {
                  id: "42-7",
                  command,
                  started_at: TIMESTAMP,
                  line: null,
                  progress: null,
                  checked: true,
                },
              ],
            },
          ],
          providers: [],
          max_sessions: 3,
        },
      }),
    );
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expectFits(page);
    // A command that runs is under the title, and does not take its room.
    if (path === "/work") {
      const title = await page.getByRole("heading", { name: /^Rebuild/ }).boundingBox();
      const state = await page.getByText(`Running: ${command}`).boundingBox();
      expect(title!.height).toBeLessThan(30);
      expect(state!.y).toBeGreaterThan(title!.y + title!.height);
    }
  });
}

test("device setup commands wrap at 320px and keep the dry run separate", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await mockChat(page);
  await page.route("**/api/usage/devices", (route) =>
    route.fulfill({
      json: { stale_after_hours: 24, devices: [] },
    }),
  );
  await page.goto("/usage/devices");
  await page.getByText("Connect a device", { exact: true }).tap();
  const commands = page.locator(".usage-connect pre");
  await expect(commands.nth(3)).toHaveText("holt usage push --dry-run");
  await expect(commands.nth(4)).toHaveText("holt usage push");
  await expectFits(page);
  expect(
    await commands.evaluateAll((items) =>
      items.every((item) => item.scrollWidth <= item.clientWidth),
    ),
  ).toBe(true);
});

for (const width of [390, 360]) {
  test(`Scout's pages and the code of a chat fit ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await mockPicks(page);
    await page.goto("/picks");
    // Work can start from the list, and the field finds what to start with.
    await expect(page.getByRole("button", { name: "Work on it with me" }).first()).toBeVisible();
    const field = page.getByRole("combobox", { name: "New chat" });
    await field.tap();
    await page.setViewportSize({ width, height: KEYBOARD.height });
    await expect(page.getByRole("navigation", { name: "Primary" })).toBeHidden();
    await field.fill("pick 12");
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(page.getByRole("option")).toBeInViewport({ ratio: 1 });
    await expectFits(page);

    await page.setViewportSize({ width, height: 740 });
    for (const path of ["/picks/replies", "/picks/chats", "/picks/new"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expectFits(page);
    }

    await mockChat(page);
    const text = `const long = "${"x".repeat(300)}";\n`.repeat(60);
    await page.route(`**/api/sessions/${ID}/files`, (route) =>
      route.fulfill({
        json: { state: "ok", paths: ["README.md", "src/a.ts", "src/deep/er/b.ts"], cut: false },
      }),
    );
    await page.route(`**/api/sessions/${ID}/file?*`, (route) =>
      route.fulfill({ json: { state: "ok", version: "a".repeat(64), text, read_only: null } }),
    );
    await page.goto(`/work/${ID}/chat`);
    await page.getByRole("button", { name: /^Code/ }).tap();
    await page.getByRole("button", { name: "README.md" }).tap();
    await expect(page.locator(".cm-line").first()).toBeVisible();
    await expectFits(page);

    // While one types, the code has all the room and the state of the file stays in sight.
    await page.locator(".cm-content").tap();
    await page.setViewportSize({ width, height: KEYBOARD.height });
    await expect(page.getByRole("group", { name: "View" })).toBeHidden();
    await expect(page.getByText("Saved", { exact: true })).toBeInViewport({ ratio: 1 });
    expect((await page.locator(".code-editor").boundingBox())!.height).toBeGreaterThan(220);
  });
}

test("a window that becomes narrow and wide again keeps the draft and the open editor", async ({
  browser,
}) => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await mockChat(page);
  await page.route(`**/api/sessions/${ID}/files`, (route) =>
    route.fulfill({ json: { state: "ok", paths: ["README.md"], cut: false } }),
  );
  await page.route(`**/api/sessions/${ID}/file?*`, (route) =>
    route.fulfill({
      json: { state: "ok", version: "a".repeat(64), text: "one\ntwo\n", read_only: null },
    }),
  );
  await page.goto(`/work/${ID}/chat`);
  await page.getByRole("button", { name: "Show the files" }).click();
  await page.getByRole("button", { name: "README.md" }).click();
  const editor = page.locator(".cm-editor");
  await expect(editor).toBeVisible();
  await editor.evaluate((element) => element.setAttribute("data-first", "true"));
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("A draft");
  for (const width of [899, 600, 390, 899, 900, 1200]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(message).toHaveValue("A draft");
    await expect(page.locator(".cm-editor[data-first]")).toHaveCount(1);
    await expect(page.locator(".scout-bar")).toHaveCount(width < 900 ? 1 : 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await expect(editor).toBeVisible();
  await page.close();
});
