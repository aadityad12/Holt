import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const ID = "holt-0123abcd";
const TIMESTAMP = new Date(Date.now() - 83_000).toISOString();
const CHOICE = { provider: "claude-chat", model: "sonnet", effort: "high" } as const;
const MODELS = {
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
};

// 1x1 teal PNG for raster image previews
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000004000000040802000000269309290000001849444154789c6364c8f09f01010186210c460280190c06003a28044e6576c21b0000000049454e44ae426082",
  "hex",
);

interface MockAttachment {
  id: string;
  name: string;
  size_bytes: number;
  media_type: string;
  kind: "pdf" | "image" | "text";
  url: string;
  body: Buffer;
}

async function mockAttachmentChat(
  page: Page,
  options: {
    failFirstStart?: boolean;
    failUploadName?: string;
    holdUploadName?: string;
  } = {},
) {
  let seq = 0;
  const uploaded = new Map<string, MockAttachment>();
  const postedStarts: Array<Record<string, unknown>> = [];
  const postedFollowups: Array<Record<string, unknown>> = [];
  let releaseHeldUpload: (() => void) | undefined;
  const heldUploadReady = new Promise<void>((resolve) => {
    releaseHeldUpload = resolve;
  });

  let openingText = "";
  let openingAttachments: MockAttachment[] = [];
  let events: Array<Record<string, unknown>> = [];
  let started = false;
  let wsPush: ((payload: string) => void) | undefined;

  const session = () => ({
    id: ID,
    key: null,
    slug: null,
    repo: null,
    title: openingText.split("\n")[0]?.trim() || openingAttachments[0]?.name || "Research paper",
    mode: "draft",
    kind: "chat",
    ...CHOICE,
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
  });

  await page.route("**/api/chat/models", (route) => route.fulfill({ json: MODELS }));
  await page.route("**/api/chat/attachments", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const rawName = route.request().headers()["x-attachment-name"] ?? "file.txt";
    const name = decodeURIComponent(rawName);
    if (options.holdUploadName !== undefined && name === options.holdUploadName) {
      await heldUploadReady;
    }
    if (options.failUploadName !== undefined && name === options.failUploadName) {
      await route.fulfill({
        status: 415,
        json: { error: "Unsupported file type. Attach a PDF, image, or UTF-8 text file." },
      });
      return;
    }
    const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    seq += 1;
    const id = `att_${String(seq).padStart(24, "0")}`;
    const lower = name.toLowerCase();
    const kind: MockAttachment["kind"] = lower.endsWith(".pdf")
      ? "pdf"
      : lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".webp")
        ? "image"
        : "text";
    const media_type =
      kind === "pdf"
        ? "application/pdf"
        : kind === "image"
          ? "image/png"
          : "text/plain; charset=utf-8";
    const record: MockAttachment = {
      id,
      name,
      size_bytes: body.length,
      media_type,
      kind,
      url: `/api/chat/attachments/${id}`,
      body,
    };
    uploaded.set(id, record);
    await route.fulfill({
      status: 201,
      json: {
        attachment: {
          id: record.id,
          name: record.name,
          size_bytes: record.size_bytes,
          media_type: record.media_type,
          kind: record.kind,
        },
      },
    });
  });

  await page.route("**/api/chat/attachments/*", async (route) => {
    const id = route.request().url().split("/").pop() ?? "";
    if (route.request().method() === "DELETE") {
      uploaded.delete(id);
      await route.fulfill({ status: 200, json: { deleted: true } });
      return;
    }
    const item = uploaded.get(id);
    if (item === undefined) {
      await route.fulfill({ status: 404, json: { error: "Not found" } });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: item.media_type,
      headers: {
        "content-disposition": `attachment; filename="download"`,
        "x-content-type-options": "nosniff",
      },
      body: item.body,
    });
  });

  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      postedStarts.push(body);
      if (options.failFirstStart && postedStarts.length === 1) {
        await route.fulfill({
          status: 502,
          json: { error: "Could not store attachments in the chat workspace." },
        });
        return;
      }
      openingText = String(body["message"] ?? "");
      const ids = (body["attachment_ids"] as string[] | undefined) ?? [];
      openingAttachments = ids
        .map((id) => uploaded.get(id))
        .filter((x): x is MockAttachment => x !== undefined);
      started = true;
      const toDto = (item: MockAttachment) => ({
        id: item.id,
        name: item.name,
        size_bytes: item.size_bytes,
        media_type: item.media_type,
        kind: item.kind,
      });
      events = [
        {
          type: "user_message",
          text: openingText,
          attachments: openingAttachments.map(toDto),
        },
        {
          type: "assistant_text",
          text: "Summary: This paper introduces a compact attention block that reduces memory bandwidth by 40% while matching baseline perplexity.",
        },
      ];
      await route.fulfill({ status: 201, json: { session: session() } });
      return;
    }
    await route.fulfill({
      json: { sessions: started ? [session()] : [], providers: [], max_sessions: 3 },
    });
  });

  await page.route(`**/api/sessions/${ID}`, async (route) => {
    await route.fulfill({ json: { session: session() } });
  });

  await page.route(`**/api/sessions/${ID}/messages`, async (route) => {
    const body = route.request().postDataJSON() as { text?: string; attachment_ids?: string[] };
    postedFollowups.push(body);
    const atts = (body.attachment_ids ?? [])
      .map((id) => uploaded.get(id))
      .filter((x): x is MockAttachment => x !== undefined)
      .map((item) => ({
        id: item.id,
        name: item.name,
        size_bytes: item.size_bytes,
        media_type: item.media_type,
        kind: item.kind,
      }));
    const userEvent = {
      type: "user_message",
      text: body.text ?? "",
      attachments: atts,
    };
    events.push(userEvent);
    const seqNum = events.length;
    wsPush?.(
      JSON.stringify({
        type: "event",
        event: {
          session_id: ID,
          seq: seqNum,
          ts: TIMESTAMP,
          type: "user_message",
          event: userEvent,
        },
      }),
    );
    await route.fulfill({ status: 201, json: { ok: true, queued: false } });
  });

  await page.routeWebSocket("**/ws/chat/*", (socket) => {
    wsPush = (payload) => socket.send(payload);
    socket.send(
      JSON.stringify({
        type: "replay",
        session_id: ID,
        events: events.map((event, index) => ({
          session_id: ID,
          seq: index + 1,
          ts: TIMESTAMP,
          type: event["type"],
          event,
        })),
        status: "idle",
        queued_count: 0,
      }),
    );
  });

  return {
    postedStarts,
    postedFollowups,
    releaseHeldUpload: () => releaseHeldUpload?.(),
  };
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

test("attaches a hostile-named PDF and raster image at 390px, keeps files on failed send, and persists across reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const mock = await mockAttachmentChat(page, {
    failFirstStart: true,
    failUploadName: "broken.bin",
  });
  const hostilePdf =
    '<img src=x onerror="window.__attXss=1">very-long-unbroken-research-paper-filename-without-spaces-2026.pdf';

  await page.goto("/new");
  const fileInput = page.locator('.new-chat-composer input[type="file"]');

  // Attach a valid hostile PDF, a raster PNG, and a file that fails server-side validation
  await fileInput.setInputFiles([
    { name: hostilePdf, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\npaper\n") },
    { name: "figure-2.png", mimeType: "image/png", buffer: TINY_PNG },
    { name: "broken.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0, 1, 2]) },
  ]);

  await expect(page.getByText(hostilePdf)).toBeVisible();
  await expect(page.getByText("figure-2.png")).toBeVisible();
  await expect(
    page.getByText("Unsupported file type. Attach a PDF, image, or UTF-8 text file."),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  // Remove the failed file before sending
  await page.getByRole("button", { name: "Remove broken.bin" }).click();
  await expect(page.getByText("broken.bin")).toHaveCount(0);

  const input = page.getByRole("textbox", { name: "Message" });
  await input.fill("Summarize section 3 and explain figure 2.");
  await page.getByRole("button", { name: "Send" }).click();

  // First send fails: text and files MUST stay intact
  await expect(page.getByRole("alert")).toHaveText(
    "Could not store attachments in the chat workspace.",
  );
  await expect(input).toHaveValue("Summarize section 3 and explain figure 2.");
  await expect(page.getByText(hostilePdf)).toBeVisible();
  await expect(page.getByText("figure-2.png")).toBeVisible();

  // Retry succeeds and navigates to the running chat
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
  expect(mock.postedStarts).toHaveLength(2);
  expect(mock.postedStarts[0]).toEqual(mock.postedStarts[1]);

  // Chat history shows both attachments by name and size, raster thumbnail only for PNG, no XSS, no horizontal scroll
  await expect(page.locator(".chat-bubble-user")).toContainText(hostilePdf);
  await expect(page.locator(".chat-bubble-user")).toContainText("figure-2.png");
  expect(await page.evaluate(() => Reflect.has(window, "__attXss"))).toBe(false);
  await expect(page.locator(".chat-bubble-user img.chat-msg-attachment-thumb")).toHaveCount(1);
  await expectNoHorizontalScroll(page);

  // Reloading keeps the attachments visible
  await page.reload();
  await expect(page.locator(".chat-bubble-user")).toContainText(hostilePdf);
  await expect(page.locator(".chat-bubble-user")).toContainText("figure-2.png");
  await expectNoHorizontalScroll(page);

  // Attach a follow-up text file inside the running chat
  const chatInput = page.locator('.chat-composer input[type="file"]');
  await chatInput.setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("follow-up notes\n") },
  ]);
  await expect(page.locator(".chat-attachments")).toContainText("notes.txt");
  await page.getByRole("textbox", { name: /Message/ }).fill("Compare with my notes.");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".chat-bubble-user").nth(1)).toContainText("notes.txt");
  expect(mock.postedFollowups).toHaveLength(1);
  await expectNoHorizontalScroll(page);
});

if (process.env["HOLT_ATTACHMENT_SCREENSHOTS"]) {
  const directory = process.env["HOLT_ATTACHMENT_SCREENSHOTS"];
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`captures composer states and chat with attachments at ${width} in ${colorScheme}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        const mock = await mockAttachmentChat(page, {
          failUploadName: "archive.zip",
          holdUploadName: "appendix-tables.pdf",
        });
        mkdirSync(directory, { recursive: true });

        await page.goto("/new");
        await page
          .getByRole("textbox", { name: "Message" })
          .fill("Summarize the main findings and check Figure 2 for any baseline issues.");
        const fileInput = page.locator('.new-chat-composer input[type="file"]');
        await fileInput.setInputFiles([
          {
            name: "efficient-attention-2026.pdf",
            mimeType: "application/pdf",
            buffer: Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(185_000, 0x20)]),
          },
          { name: "figure-2.png", mimeType: "image/png", buffer: TINY_PNG },
          {
            name: "appendix-tables.pdf",
            mimeType: "application/pdf",
            buffer: Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(42_000, 0x20)]),
          },
          { name: "archive.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04") },
        ]);

        // Wait until ready + failed + uploading are all rendered simultaneously
        await expect(
          page.getByRole("listitem").filter({ hasText: "efficient-attention-2026.pdf" }),
        ).toHaveAttribute("data-state", "ready");
        await expect(
          page
            .getByRole("listitem")
            .filter({ hasText: "appendix-tables.pdf" })
            .getByText("Uploading…"),
        ).toBeVisible();
        await expect(
          page.getByText("Unsupported file type. Attach a PDF, image, or UTF-8 text file."),
        ).toBeVisible();
        await expectNoHorizontalScroll(page);
        await page.screenshot({
          path: join(directory, `composer-states-${width}-${colorScheme}.png`),
        });

        // Finish held upload, remove failed item, and start the chat
        mock.releaseHeldUpload();
        await expect(page.getByText("Uploading…")).toHaveCount(0);
        await page.getByRole("button", { name: "Remove archive.zip" }).click();
        await page.getByRole("button", { name: "Send" }).click();
        await expect(page).toHaveURL(new RegExp(`/work/${ID}/chat$`));
        await expect(page.getByText(/compact attention block/)).toBeVisible();
        await expectNoHorizontalScroll(page);
        await page.screenshot({
          path: join(directory, `chat-attachments-${width}-${colorScheme}.png`),
        });
      });
    }
  }
}
