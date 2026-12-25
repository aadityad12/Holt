import { expect, test } from "@playwright/test";

const ID = "holt-0123abcd";
const AT = "2026-12-16T08:00:00.000Z";
const CHOICE = { provider: "claude", model: "opus", effort: "high" } as const;
const PROVIDERS = [
  {
    provider: "claude",
    label: "Claude",
    source: "config",
    default_model: "opus",
    default_effort: "high",
    models: [{ id: "opus", display_name: "Opus 5.5", supported_efforts: ["low", "high"] }],
  },
];

test("picks a paused chat up again with the next message at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let running = false;
  const calls: string[] = [];
  const said = [{ type: "assistant_text", text: "The fix is half there already." }] as {
    type: string;
    text: string;
  }[];
  const session = () => ({
    id: ID,
    key: "org/upstream#7",
    slug: "org__upstream__7",
    repo: "org/upstream",
    title: null,
    mode: "pair",
    kind: "chat",
    ...CHOICE,
    permission: "edit",
    status: running ? "running" : "ended",
    can_continue: !running,
    tmux_name: ID,
    started_at: AT,
    agent_started_at: AT,
    ended_at: running ? null : AT,
    exit_code: null,
    end_reason: running ? null : "unattended",
    started_by: "owner",
    unattended_since: null,
    own_changed: false,
    own_changed_at: null,
    own_banner: null,
    viewers: 0,
  });
  await page.route("**/api/chat/models", (route) =>
    route.fulfill({ json: { last_choice: CHOICE, providers: PROVIDERS } }),
  );
  await page.route(`**/api/sessions/${ID}`, (route) =>
    route.fulfill({ json: { session: session() } }),
  );
  await page.route(`**/api/sessions/${ID}/continue`, async (route) => {
    calls.push("continue");
    running = true;
    await route.fulfill({ json: { session: session() } });
  });
  await page.route(`**/api/sessions/${ID}/messages`, async (route) => {
    const { text } = route.request().postDataJSON() as { text: string };
    calls.push(text);
    said.push({ type: "user_message", text });
    await route.fulfill({ json: { ok: true, queued: false } });
  });
  await page.routeWebSocket("**/ws/chat/*", (socket) => {
    socket.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: said.map((event, index) => ({
          session_id: ID,
          seq: index + 1,
          ts: AT,
          type: event.type,
          event,
        })),
        status: running ? "working" : "ended",
        queued_count: 0,
        model_state: { active: CHOICE, pending: null, providers: PROVIDERS },
      }),
    );
    if (!running) void socket.close({ code: 4410, reason: "session ended" });
  });

  await page.goto(`/work/${ID}/chat`);
  await expect(page.locator(".chat-state")).toHaveText("Paused");
  await expect(page.getByText(/The agent is not running/)).toBeVisible();
  const input = page.getByRole("textbox", { name: "Message" });
  await input.fill("It is free, go on");
  const directory = process.env["HOLT_CHAT_SCREENSHOTS"];
  if (directory) await page.screenshot({ path: `${directory}/paused-390.png` });
  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.locator(".chat-state")).toHaveText("Working");
  await expect(page.getByText("It is free, go on")).toBeVisible();
  await expect(page.getByText(/The agent is not running/)).toHaveCount(0);
  await expect(input).toHaveValue("");
  expect(calls).toEqual(["continue", "It is free, go on"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
