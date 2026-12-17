/**
 * Boundary: what a stranger writes, or an agent prints, stays inert in the
 * owner's browser (docs/threat-model.md §2, "Malicious issue rendered in the
 * web app"). The built app runs in Chromium under the Content-Security-Policy
 * Holt sends.
 */
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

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
    if (message.type() === "error") seen.errors.push(message.text());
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
        ".safe-markdown svg, .safe-markdown form, .safe-markdown style",
    )) {
      found.push(`element ${element.tagName.toLowerCase()}`);
    }
    if ("__xss" in window) found.push("a payload ran");
    return found;
  });
}

async function expectInert(page: Page, markers: string[]): Promise<void> {
  for (const marker of markers) {
    await expect(page.getByText(`MARK-${marker}`).first(), marker).toBeAttached();
  }
  expect(await activeContent(page)).toEqual([]);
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

test("hostile Markdown stays inert on the dashboard", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expectInert(page, ["comment"]);
  expectQuiet(seen);
});

test("hostile briefings stay inert on the picks page", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.goto("/picks");
  const toggles = page.getByRole("button", { name: "Show briefing" });
  await expect(toggles.first()).toBeVisible();
  while ((await toggles.count()) > 0) await toggles.first().click();
  // The list's own title, then the briefing it fetched.
  await expectInert(page, ["ready-title", "work-summary", "work-why", "work-risk"]);
  expectQuiet(seen);
});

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

test("a hostile transcript is text on the history page", async ({ page }) => {
  const seen = await watch(page);
  await useFixture(page, "hostile");
  await page.goto("/history");
  await page.getByRole("button", { name: "View transcript" }).click();
  await expect(page.locator("pre.transcript")).toContainText("<script>window.__xss = 'script'");
  await expectInert(page, ["outcome", "transcript"]);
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

/** Ways a program can ask a terminal to write the clipboard. */
const CLIPBOARD_SEQUENCES: [string, string][] = [
  ["BEL", `${esc}]52;c;${clip}${bel}`],
  ["ST", `${esc}]52;c;${clip}${st}`],
  ["tmux passthrough, BEL", `${esc}Ptmux;${esc}${esc}]52;c;${clip}${bel}${st}`],
  ["tmux passthrough, ST", `${esc}Ptmux;${esc}${esc}]52;c;${clip}${esc}${st}${st}`],
  ["8-bit", `\u009d52;c;${clip}\u009c`],
];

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
  const writes = await page.evaluate(
    () => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites,
  );
  expect(writes).toEqual([]);
  expectQuiet(seen);
});
