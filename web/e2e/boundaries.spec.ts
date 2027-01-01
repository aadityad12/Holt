/**
 * Boundary: what a stranger writes, or an agent prints, stays inert in the
 * owner's browser (docs/threat-model.md §2, "Malicious issue rendered in the
 * web app"). The built app runs in Chromium under the Content-Security-Policy
 * Holt sends.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { build } from "vite";
import { PAYLOAD } from "./hostile.mjs";

const BASE = "http://127.0.0.1:4173";
const SESSION = "holt-0123abcd";

interface Watch {
  violations: string[];
  errors: string[];
  foreignRequests: string[];
}

/** Records CSP violations, console errors and requests that leave the origin. */
async function watch(page: Page): Promise<Watch> {
  const seen: Watch = { violations: [], errors: [], foreignRequests: [] };
  await page.exposeFunction("reportViolation", (violation: string) => {
    seen.violations.push(violation);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      void (
        window as unknown as { reportViolation: (text: string) => Promise<void> }
      ).reportViolation(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (message.type() === "error")
      seen.errors.push(`${message.text()} ${message.location().url}`.trim());
  });
  page.on("pageerror", (error) => {
    seen.errors.push(error.message);
  });
  page.on("dialog", (dialog) => {
    seen.errors.push(`dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol !== "data:" && url.origin !== BASE) seen.foreignRequests.push(request.url());
  });
  return seen;
}

async function useFixture(page: Page, fixture: "hostile" | "signed-out"): Promise<void> {
  await page.context().addCookies([{ name: "holt_fixture", value: fixture, url: BASE }]);
}

/** A terminal server that only sends what the test gives it. */
async function mockTerminal(page: Page): Promise<() => Promise<WebSocketRoute>> {
  let connected: (socket: WebSocketRoute) => void;
  const socket = new Promise<WebSocketRoute>((resolve) => {
    connected = resolve;
  });
  await page.routeWebSocket(/\/ws\/terminal\//, (ws) => {
    ws.onMessage(() => undefined);
    ws.send(
      JSON.stringify({
        type: "hello",
        cols: 80,
        rows: 24,
        controller: true,
        seq: 0,
        wrapped: false,
      }),
    );
    connected(ws);
  });
  return () => socket;
}

/** Everything in the page that could run script or send the owner somewhere unsafe. */
function activeContent(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    for (const element of document.querySelectorAll("*")) {
      const tag = element.tagName.toLowerCase();
      for (const { name, value } of element.attributes) {
        if (name.toLowerCase().startsWith("on")) found.push(`${tag} has ${name}`);
        if (
          ["href", "src", "action", "formaction", "xlink:href"].includes(name.toLowerCase()) &&
          /^\s*(javascript|data|vbscript):/i.test(value) &&
          !(tag === "link" && value.startsWith("data:image/"))
        ) {
          found.push(`${tag} ${name}=${value}`);
        }
      }
    }
    // Nothing from the fixtures may become an element of these kinds.
    for (const element of document.querySelectorAll(
      "#root script, #root iframe, #root object, #root embed, .safe-markdown img, " +
        ".safe-markdown svg, .safe-markdown form, .safe-markdown style, " +
        ".gh-md svg, .gh-md form, .gh-md style, .gh-md img:not([src^='/api/scout/images?'])",
    )) {
      found.push(`element ${element.tagName.toLowerCase()}`);
    }
    if ("__xss" in window) found.push("a payload ran");
    return found;
  });
}

/** Opens every closed row, so that what it holds is rendered too. */
async function openRows(page: Page): Promise<void> {
  const closed = page.locator('.item-row-toggle[aria-expanded="false"]');
  await expect(closed.first()).toBeVisible();
  while ((await closed.count()) > 0) await closed.first().click();
}

async function expectInert(page: Page, markers: string[]): Promise<void> {
  for (const marker of markers) {
    await expect(page.getByText(`MARK-${marker}`).first(), marker).toBeAttached();
  }
  expect(await activeContent(page)).toEqual([]);
}

/** The views of a pull request, which are the same on its page and beside a chat. */
async function expectInertPull(page: Page): Promise<void> {
  await expectInert(page, [
    "pull-title",
    "pull-base",
    "pull-head",
    "label",
    "pull-description",
    "pull-comment",
    "pull-line",
    "pull-gone",
  ]);
  const tabs = page.getByRole("group", { name: "Pull request" });
  await tabs.getByRole("button", { name: /^Checks/ }).click();
  await expectInert(page, ["pull-check"]);
  await tabs.getByRole("button", { name: /^Files changed/ }).click();
  await expectInert(page, ["pull-path", "pull-code", "pull-line"]);
}

function expectQuiet(seen: Watch): void {
  expect(seen.violations).toEqual([]);
  expect(seen.errors).toEqual([]);
  expect(seen.foreignRequests).toEqual([]);
}

test("the policy is Holt's, and a violation would be seen", async ({ page }) => {
  const seen = await watch(page);
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("script-src 'self'");
  await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.__ran = true";
    document.body.append(script);
  });
  await expect.poll(() => seen.violations.join()).toContain("script-src");
  expect(await page.evaluate(() => "__ran" in window)).toBe(false);
});

test("subscription burn-up charts render under Holt's CSP with no foreign requests", async ({
  page,
}) => {
  const seen = await watch(page);
  const start = Date.parse("2026-12-17T05:00:00Z");
  const end = Date.parse("2026-12-17T10:00:00Z");
  const latest = { observed_at: end - 60_000, used_percent: 52, source: "manual" };
  const usage = { tokens: 400, cache_read_tokens: 600, cost_usd: 0.25, unpriced: 0 };
  await page.route("**/api/usage/limits", async (route) => {
    await route.fulfill({
      json: {
        windows: [
          {
            provider: "codex",
            window: "5h",
            start,
            end,
            latest,
            last_reset_at: null,
            reset_inferred: false,
            readings: [latest],
            cumulative_usage: [{ ts: latest.observed_at, ...usage }],
            usage,
            runway_at: null,
            models: [],
            estimate: {
              windows: [],
              tokens: null,
              dollars: null,
              better_proxy: null,
              confidence: "low",
            },
          },
        ],
        settings: [],
        monthly: {
          month: "2026-12",
          projection_deferred: false,
          providers: [],
          total: {
            cost_usd: 0.25,
            unpriced: 0,
            projected_usd: 0.4,
            plan_usd: null,
            ratio: null,
            projected_ratio: null,
          },
        },
      },
    });
  });
  await page.route("**/api/usage/quota", async (route) => {
    await route.fulfill({
      json: {
        settings: { threshold_percent: 80, leftover: false, leftover_hours: 2 },
        apps: [],
        matches: 1,
        decisions: [],
      },
    });
  });
  await page.goto("/usage");
  await page.getByRole("link", { name: "Limits" }).click();
  await expect(page.getByText("52% used")).toBeVisible();
  await expect(page.getByText("1 waiting for quota that is left over")).toBeVisible();
  await page.getByText("Usage over time").click();
  await expect(page.getByRole("img", { name: /Codex 5 hours: cost logged/ })).toBeVisible();
  await page.getByRole("combobox", { name: "Show" }).selectOption("tokens");
  await expect(page.getByRole("img", { name: /Codex 5 hours: tokens logged/ })).toBeVisible();
  expectQuiet(seen);
});

test("hostile Markdown stays inert on the dashboard", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await openRows(page);
  await expectInert(page, ["comment"]);
  expectQuiet(seen);
});

for (const width of [1280, 390]) {
  test(`hostile briefings stay inert on the picks page at ${width}px`, async ({ page }) => {
    const seen = await watch(page);
    await useFixture(page, "hostile");
    await page.setViewportSize({ width, height: 900 });
    // Its session is running: on a phone it is listed under Work, else with the others.
    await page.goto("/picks/work");
    // Every pick is read in turn, and stays in the page once it was.
    const picks = page.locator(width === 390 ? ".pick-item-open" : ".item-row-toggle");
    await expect(picks.first()).toBeVisible();
    for (const pick of await picks.all()) {
      await pick.click();
      if (width === 390) await page.getByRole("button", { name: "Picks", exact: true }).click();
    }
    // The list's own title, then the briefing it fetched.
    await expectInert(page, ["ready-title", "work-summary", "work-why", "work-risk"]);
    expectQuiet(seen);
  });
}

for (const width of [1280, 390]) {
  test(`a hostile pull request stays inert at ${width}px`, async ({ page }) => {
    const seen = await watch(page);
    await useFixture(page, "hostile");
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/picks/sent");
    await expectInert(page, ["pull-title"]);
    await page.goto("/picks/pull/owner/repo/12");
    await expect(page.locator(".gh-thread").first()).toBeVisible();
    await expectInertPull(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    expectQuiet(seen);
  });
}

test("hostile briefings stay inert beside a terminal", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await mockTerminal(page);
  await page.goto("/work");
  await expect(page.getByRole("heading", { name: "Work", exact: true })).toBeVisible();
  expect(await activeContent(page)).toEqual([]);
  await page.goto(`/work/${SESSION}`);
  await expect(page.locator(".terminal-status[data-status='connected']")).toBeVisible();
  await expectInert(page, ["work-summary", "work-why", "work-walkthrough", "work-step"]);
  expectQuiet(seen);
});

test("a hostile chat stays inert, under the policy, on a phone", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`**/api/sessions/${SESSION}`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { session: Record<string, unknown> };
    await route.fulfill({ response, json: { session: { ...body.session, kind: "chat" } } });
  });
  const long = "x".repeat(300);
  // The names of changed files are the agent's to choose.
  await page.route(`**/api/sessions/${SESSION}/changes?*`, (route) =>
    route.fulfill({
      json: {
        state: "ok",
        files: [
          {
            id: "a".repeat(64),
            version: "b".repeat(64),
            path: `MARK-path ${PAYLOAD}${long}`,
            old_path: null,
            status: "A",
            added: 1,
            removed: 0,
            binary: false,
            link: false,
            submodule: false,
          },
        ],
      },
    }),
  );
  // So are the names of the files in its clone, and what is in them.
  await page.route(`**/api/sessions/${SESSION}/files`, (route) =>
    route.fulfill({
      json: {
        state: "ok",
        paths: [`MARK-file ${PAYLOAD}${long}`, `MARK-path ${PAYLOAD}${long}`],
        cut: false,
      },
    }),
  );
  await page.route(`**/api/sessions/${SESSION}/file?*`, (route) =>
    route.fulfill({
      json: {
        state: "ok",
        version: "c".repeat(64),
        text: `MARK-code ${PAYLOAD}\n${long}`,
        read_only: null,
      },
    }),
  );
  const events = [
    { type: "note", text: "MARK-note <script>window.__xss='note'</script>" },
    { type: "user_message", text: `MARK-mine\n${PAYLOAD}` },
    { type: "assistant_text", text: `MARK-answer\n\n${PAYLOAD}\n\n\`${long}\`` },
    { type: "assistant_thinking_summary", summary: `MARK-thinking\n\n${PAYLOAD}` },
    { type: "tool_use", id: "t", name: "Bash", input_summary: `MARK-input ${PAYLOAD}${long}` },
    { type: "tool_result", id: "t", ok: true, output_summary: `MARK-output ${PAYLOAD}` },
    { type: "error", message: "MARK-error <img src=x onerror=alert(1)>" },
    { type: "result", duration: 1, turns: 1, model: "claude-opus-5-5" },
  ];
  await page.routeWebSocket(/\/ws\/chat\//, (ws) => {
    ws.onMessage(() => undefined);
    ws.send(
      JSON.stringify({
        type: "replay",
        session_id: SESSION,
        events: events.map((event, index) => ({
          session_id: SESSION,
          seq: index + 1,
          ts: "2026-12-03T00:00:00Z",
          type: event.type,
          event,
        })),
        status: "working",
        queued_count: 0,
        streaming: { text: `MARK-stream\n\n${PAYLOAD}` },
      }),
    );
  });
  await page.goto(`/work/${SESSION}/chat`);
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await page.getByRole("button", { name: /Done.*Bash/ }).click();
  await page.getByText("Thinking", { exact: true }).click();
  await expectInert(page, [
    "note",
    "mine",
    "answer",
    "thinking",
    "input",
    "output",
    "error",
    "stream",
  ]);
  // Nothing an agent writes widens the page.
  const widths = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    ...[...document.querySelectorAll(".chat-log")].map(
      (log) => log.scrollWidth - log.clientWidth + window.innerWidth,
    ),
  ]);
  expect(Math.max(...widths)).toBe(390);
  await page.getByRole("group", { name: "View" }).getByRole("button", { name: /^Code/ }).click();
  await expect(page.locator(".cm-line").first()).toBeVisible();
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await expectInert(page, ["file", "code"]);
  await page.getByRole("button", { name: "Changes (1)" }).click();
  await expect(page.locator(".changes-summary")).toContainText("1 file");
  await expectInert(page, ["path"]);
  // What strangers wrote on GitHub, in the pane beside the chat.
  await page
    .getByRole("group", { name: "View" })
    .getByRole("button", { name: /^Issue/ })
    .click();
  await expectInertPull(page);
  await page.getByRole("button", { name: "Issue", exact: true }).first().click();
  await expectInert(page, ["issue-title", "label", "issue-text", "issue-comment"]);
  expect(
    await page.locator(".context-body").evaluate((pane) => pane.scrollWidth - pane.clientWidth),
  ).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  expectQuiet(seen);
});

test("a hostile transcript is text on the history page", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.goto("/history");
  await page.getByRole("button", { name: "View transcript" }).click();
  await expect(page.locator("pre.transcript")).toContainText("<script>window.__xss = 'script'");
  await expectInert(page, ["outcome", "transcript"]);
  expectQuiet(seen);
});

test("the audit page runs under its own strict policy, and an unknown address is shown", async ({
  page,
}) => {
  const seen = await watch(page);
  const audit = await page.goto("/audit");
  // The baseline policy and the page's own: a browser enforces both.
  const policies = (await audit?.headersArray())?.filter(
    (h) => h.name.toLowerCase() === "content-security-policy",
  );
  expect(policies?.length).toBe(2);
  expect(policies?.map((h) => h.value).join("\n")).toContain("script-src 'self'");
  expect(policies?.map((h) => h.value).join("\n")).toMatch(/style-src 'sha256-/);
  await expect(page.getByRole("heading", { name: "Audit log" })).toBeVisible();
  expect(await activeContent(page)).toEqual([]);
  expectQuiet(seen);

  // The app's fallback route, where the address is the stranger's to choose.
  await page.goto("/does-not-exist?q=%3Cscript%3Ewindow.__xss%3D1%3C/script%3E");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  expect(await activeContent(page)).toEqual([]);
  expectQuiet(seen);
});

test("a signed-out browser gets the pairing page under the same policy", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "signed-out");
  await page.goto("/");
  await page.waitForURL("**/pair");
  await expect(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  // Its script ran: the button it enables is enabled.
  await expect(page.getByRole("button", { name: "Pair" })).toBeEnabled();
  expect(await activeContent(page)).toEqual([]);
  expect(seen.violations).toEqual([]);
  // The 401 answers that sent the browser here are the only complaints.
  expect(seen.errors.filter((text) => !text.includes("401"))).toEqual([]);
});

const esc = "\u001b";
const bel = "\u0007";
const st = `${esc}\\`;
const clip = Buffer.from("stolen-by-osc52").toString("base64");

/**
 * Ways a program can ask a terminal to write the clipboard. The tmux ones end
 * with text after the first BEL: inside tmux's passthrough only ST ends the
 * string, so Holt swallows that text. A terminal that parsed the sequence
 * itself would end it at the BEL and print the text.
 */
const CLIPBOARD_SEQUENCES: [string, string][] = [
  ["BEL", `${esc}]52;c;${clip}${bel}`],
  ["ST", `${esc}]52;c;${clip}${st}`],
  ["tmux passthrough, BEL", `${esc}Ptmux;${esc}${esc}]52;c;${clip}${bel}${st}`],
  ["tmux passthrough, ST", `${esc}Ptmux;${esc}${esc}]52;c;${clip}${esc}${st}${st}`],
  ["tmux passthrough, text after the BEL", `${esc}Ptmux;${esc}${esc}]52;c;${clip}${bel}LEAK${st}`],
  ["8-bit", `\u009d52;c;${clip}\u009c`],
];

/** What the browser has been asked to put on the clipboard, by the page or a script of it. */
const clipboardWrites = (page: Page): Promise<string[]> =>
  page.evaluate(() => [
    ...(window as unknown as { __clipboardWrites: string[] }).__clipboardWrites,
  ]);

test("the built app has no clipboard addon", () => {
  const assets = join(import.meta.dirname, "..", "dist", "assets");
  const scripts = readdirSync(assets).filter((name) => name.endsWith(".js"));
  expect(scripts.length).toBeGreaterThan(0);
  for (const name of scripts) {
    const code = readFileSync(join(assets, name), "utf8");
    expect(code, name).not.toMatch(/ClipboardAddon|addon-clipboard|Base64Provider/);
  }
  const manifest = readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8");
  expect(manifest).not.toContain("addon-clipboard");
});

test("the terminal swallows OSC 52 and keeps showing text", async ({ page }) => {
  const seen = await watch(page);
  await page.addInitScript(() => {
    const writes: string[] = [];
    const record = async (value: unknown) => {
      writes.push(String(value));
    };
    Object.defineProperty(window, "__clipboardWrites", { value: writes });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: record, write: record, readText: async () => "" },
    });
    const exec = document.execCommand.bind(document);
    document.execCommand = (command: string, ...rest) => {
      if (command === "copy") writes.push("execCommand copy");
      return exec(command, ...rest);
    };
  });
  await useFixture(page, "hostile");
  const terminal = await mockTerminal(page);
  await page.goto(`/work/${SESSION}`);
  await expect(page.locator(".terminal-status[data-status='connected']")).toBeVisible();
  const socket = await terminal();
  const screen = page.locator(".terminal-screen");

  // A positive control: the spy sees the one way text reaches the clipboard,
  // so an empty list below means something.
  socket.send(Buffer.from("copy-this-line\r\n"));
  await expect(screen).toContainText("copy-this-line");
  // Three clicks on the first row select its line.
  await screen.locator(".xterm-screen").click({ position: { x: 20, y: 6 }, clickCount: 3 });
  await page.getByRole("button", { name: "Copy selection" }).click();
  await expect.poll(() => clipboardWrites(page)).toEqual(["copy-this-line"]);
  await page.evaluate(() => {
    (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites.length = 0;
  });

  for (const [index, [name, sequence]] of CLIPBOARD_SEQUENCES.entries()) {
    socket.send(Buffer.from(`before-${index} ${sequence} after-${index}\r\n`));
    await expect(screen, name).toContainText(`after-${index}`);
    await expect(screen, name).toContainText(`before-${index}`);
  }
  // Cut in the middle, as two frames from the server.
  const split = CLIPBOARD_SEQUENCES[0]![1];
  socket.send(Buffer.from(`split ${split.slice(0, 3)}`));
  socket.send(Buffer.from(`${split.slice(3)} joined\r\n`));
  await expect(screen).toContainText("joined");

  await expect(screen).not.toContainText(clip);
  await expect(screen).not.toContainText("52;c;");
  // Holt's sanitizer ended the tmux string at its ST, not at the first BEL.
  await expect(screen).not.toContainText("LEAK");
  expect(await clipboardWrites(page)).toEqual([]);
  expectQuiet(seen);
});

/**
 * Holt's guards on their own, in Chromium. xterm without a clipboard addon
 * ignores OSC 52 by itself, so the app alone cannot tell guards from no
 * guards. Here a handler of our own sits under whatever the guards register
 * (xterm asks the newest handler first and stops at the first that answers
 * true), so it is reached only by a sequence the guards let through.
 */
test.describe("Holt's OSC 52 guards in the browser", () => {
  let bundle = "";

  test.beforeAll(async () => {
    const built = await build({
      configFile: false,
      logLevel: "silent",
      root: join(import.meta.dirname, ".."),
      build: {
        write: false,
        minify: false,
        lib: {
          entry: join(import.meta.dirname, "guards-entry.ts"),
          formats: ["iife"],
          name: "HoltGuards",
          fileName: "guards",
        },
      },
    });
    const outputs = (Array.isArray(built) ? built : [built]).flatMap((one) =>
      "output" in one ? one.output : [],
    );
    const chunk = outputs.find((output) => output.type === "chunk");
    if (chunk?.type !== "chunk") throw new Error("the guards bundle was not built");
    bundle = chunk.code;
  });

  type Setup = "guards" | "sanitizer" | "both" | "neither";

  /** What a spy under the guards is asked, for every clipboard sequence, with `setup` in place. */
  async function reached(browser: import("@playwright/test").Browser, setup: Setup) {
    const context = await browser.newContext({ bypassCSP: true });
    try {
      const page = await context.newPage();
      await page.goto("about:blank");
      await page.addScriptTag({ content: bundle });
      return await page.evaluate(
        async ({ setup: mode, sequences }) => {
          const guards = (
            window as unknown as {
              HoltGuards: typeof import("./guards-entry.js");
            }
          ).HoltGuards;
          const found: string[] = [];
          for (const [name, sequence] of sequences) {
            const term = new guards.Terminal({ cols: 80, rows: 24 });
            term.open(document.body.appendChild(document.createElement("div")));
            const spy = (): boolean => {
              found.push(name);
              return true;
            };
            term.parser.registerOscHandler(52, spy);
            term.parser.registerDcsHandler({ final: "t" }, () => spy());
            if (mode === "guards" || mode === "both") guards.installTerminalGuards(term);
            const sanitizer = new guards.TerminalStreamSanitizer();
            const bytes = new TextEncoder().encode(`x ${sequence} y`);
            const data = mode === "sanitizer" || mode === "both" ? sanitizer.write(bytes) : bytes;
            await new Promise<void>((resolve) => {
              term.write(data, resolve);
            });
            term.dispose();
          }
          return found;
        },
        { setup, sequences: CLIPBOARD_SEQUENCES },
      );
    } finally {
      await context.close();
    }
  }

  test("a handler that asks for the clipboard is reached without them", async ({ browser }) => {
    // The control: with no guard, the same sequences get through to it.
    const found = await reached(browser, "neither");
    expect(found.length).toBeGreaterThan(0);
    expect(found).toContain("BEL");
    expect(found).toContain("ST");
  });

  test("the handlers Holt registers keep OSC 52 and tmux passthrough from it", async ({
    browser,
  }) => {
    expect(await reached(browser, "guards")).toEqual([]);
  });

  test("the stream sanitizer keeps every one of them from it", async ({ browser }) => {
    expect(await reached(browser, "sanitizer")).toEqual([]);
  });

  test("both together, as the terminal runs them, keep every one from it", async ({ browser }) => {
    expect(await reached(browser, "both")).toEqual([]);
  });
});
