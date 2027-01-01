import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHAT_ATTACHMENT_MAX_CHAT_BYTES,
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
  CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE,
  CHAT_ATTACHMENT_TTL_MS,
} from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import {
  buildContentDisposition,
  ChatAttachmentService,
  cleanOriginalName,
  formatAttachmentsForAgent,
} from "../src/chat/attachments.js";
import { buildHandoff } from "../src/chat/handoff.js";
import { AgentctlError, CHAT_ATTACHMENTS_ROOT } from "../src/workspaces/agentctl.js";
import { ORIGIN, PHONE, startFullApp, type FullApp } from "./boundaries/full-app.js";
import { makeTempDir } from "./helpers.js";

const AGENT_RUNNER = fileURLToPath(new URL("../../agent-runner", import.meta.url));
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const VALID_TEXT = Buffer.from("Paper notes\nSection 1: overview\n", "utf8");

function rawRequest(
  socketPath: string,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function uploadFile(
  app: FullApp,
  cookie: string,
  name: string,
  body: Buffer,
  extraHeaders: Record<string, string> = {},
) {
  return rawRequest(app.webSocket, {
    method: "POST",
    path: "/api/chat/attachments",
    headers: {
      cookie,
      origin: ORIGIN,
      "x-forwarded-for": PHONE,
      "content-type": "application/octet-stream",
      "content-length": String(body.length),
      "x-attachment-name": encodeURIComponent(name),
      ...extraHeaders,
    },
    body,
  });
}

const apps: FullApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.server.close()));
  vi.unstubAllEnvs();
});

async function makeApp() {
  const app = await startFullApp({
    providers: {
      "claude-chat": {
        argv: ["claude"],
        prompt: "",
        supports_read_only: true,
        read_only_args: ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"],
      },
      "codex-chat": {
        argv: ["codex"],
        prompt: "",
        supports_read_only: false,
        read_only_args: [],
      },
    },
  });
  apps.push(app);
  const { cookie } = await app.pair();
  return { app, cookie };
}

describe("attachment helpers and sanitization", () => {
  it("cleans hostile filenames without allowing path traversal or control chars", () => {
    expect(cleanOriginalName("../../etc/passwd\r\n")).toBe("passwd");
    expect(cleanOriginalName("paper<img src=x onerror=alert(1)>.pdf")).toBe(
      "paper<img src=x onerror=alert(1)>.pdf",
    );
    expect(cleanOriginalName("   \u0000\u001f   ")).toBe("attachment");
    expect(cleanOriginalName("a".repeat(400) + ".pdf").length).toBeLessThanOrEqual(255);
    const emoji = cleanOriginalName(encodeURIComponent("\u{1F600}".repeat(200)));
    expect(emoji.length).toBe(254);
    expect(() => encodeURIComponent(emoji)).not.toThrow();
  });

  it("builds safe Content-Disposition attachment headers", () => {
    const header = buildContentDisposition('evil"\r\n;filename=pwn.html');
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).not.toContain("\r");
    expect(header).not.toContain("\n");
    expect(header).toContain("filename*=UTF-8''");
  });

  it("marks attached file paths and names as untrusted data with a random nonce", () => {
    const formatted = formatAttachmentsForAgent([
      {
        name: "paper.pdf",
        stored_path: `${CHAT_ATTACHMENTS_ROOT}/holt-1234abcd/att_0123456789abcdef01234567.pdf`,
        media_type: "application/pdf",
        size_bytes: 1234,
      },
    ]);
    expect(formatted).toContain(
      `${CHAT_ATTACHMENTS_ROOT}/holt-1234abcd/att_0123456789abcdef01234567.pdf`,
    );
    expect(formatted).toContain("paper.pdf");
    expect(formatted).toContain("untrusted data");
  });

  it("includes earlier attachment paths in provider switch handoff records", () => {
    const handoff = buildHandoff({
      returning: false,
      mode: "draft",
      events: [
        {
          session_id: "holt-1234abcd",
          seq: 1,
          ts: "2026-12-23T00:00:00.000Z",
          type: "user_message",
          event: {
            type: "user_message",
            text: "Read this paper",
            attachments: [
              {
                id: "att_0123456789abcdef01234567",
                name: "attention.pdf",
                size_bytes: 5120,
                media_type: "application/pdf",
                kind: "pdf",
              },
            ],
          },
        },
        {
          session_id: "holt-1234abcd",
          seq: 2,
          ts: "2026-12-23T00:00:05.000Z",
          type: "assistant_text",
          event: {
            type: "assistant_text",
            text: "It introduces transformers.",
          },
        },
      ],
      attachmentPath: (id) =>
        id === "att_0123456789abcdef01234567"
          ? `${CHAT_ATTACHMENTS_ROOT}/holt-1234abcd/${id}.pdf`
          : undefined,
    })?.text;
    expect(handoff).toContain("attention.pdf");
    expect(handoff).toContain(
      `${CHAT_ATTACHMENTS_ROOT}/holt-1234abcd/att_0123456789abcdef01234567.pdf`,
    );
  });
});

describe("runner permission boundaries for attachments", () => {
  it("grants Claude draft mode narrow read-only access only to that chat's attachment folder", async () => {
    const claude = (await import(pathToFileURL(join(AGENT_RUNNER, "chat-claude.mjs")).href)) as {
      buildArgs: (config: object, run?: object) => string[];
      argsProblem: (args: readonly string[]) => string | undefined;
    };
    const attDir = "/srv/agent/chat-attachments/holt-abcdef12";

    const draftArgs = claude.buildArgs({
      mode: "draft",
      command: "claude",
      args: [],
      attachmentsDir: attDir,
    });
    const idx = draftArgs.indexOf("--allowedTools");
    expect(idx).toBeGreaterThan(-1);
    expect(draftArgs[idx + 1]).toBe(`Read(/${attDir}/**)`);
    expect(draftArgs).not.toContain("--add-dir");

    // pair and own modes do not auto-allow reads without asking
    for (const mode of ["pair", "own"]) {
      const args = claude.buildArgs({
        mode,
        command: "claude",
        args: [],
        attachmentsDir: attDir,
      });
      expect(args).not.toContain("--allowedTools");
    }

    // Invalid attachment dir is ignored, and user --add-dir is rejected by argsProblem
    const badDirArgs = claude.buildArgs({
      mode: "draft",
      command: "claude",
      args: [],
      attachmentsDir: "/srv/agent/chat-attachments/../etc",
    });
    expect(badDirArgs).not.toContain("--allowedTools");
    expect(claude.argsProblem(["--add-dir", "/tmp"])).toMatch(/--add-dir/);
  });

  it("filters Codex native localImage inputs strictly to raster images inside the chat folder", async () => {
    const common = (await import(pathToFileURL(join(AGENT_RUNNER, "chat-common.mjs")).href)) as {
      safeImagePaths: (paths: unknown, attachmentsDir: unknown) => string[];
    };
    const attDir = "/srv/agent/chat-attachments/holt-abcdef12";
    const validPng = `${attDir}/att_0123456789abcdef01234567.png`;
    const validWebp = `${attDir}/att_fedcba9876543210fedcba98.webp`;
    const pdfPath = `${attDir}/att_0123456789abcdef01234567.pdf`;
    const otherChat = "/srv/agent/chat-attachments/holt-99999999/att_0123456789abcdef01234567.png";
    const traversal = `${attDir}/../holt-99999999/att_0123456789abcdef01234567.png`;

    expect(
      common.safeImagePaths([validPng, validWebp, pdfPath, otherChat, traversal], attDir),
    ).toEqual([validPng, validWebp]);
    expect(common.safeImagePaths([validPng], undefined)).toEqual([]);
  });
});

describe("chat attachment HTTP, broker, retry, handoff, cleanup and TTL", () => {
  it("enforces owner auth, Origin, agent-socket refusal, and Content-Type boundaries", async () => {
    const { app, cookie } = await makeApp();

    // Missing Origin on POST upload
    const noOrigin = await rawRequest(app.webSocket, {
      method: "POST",
      path: "/api/chat/attachments",
      headers: {
        cookie,
        "x-forwarded-for": PHONE,
        "content-type": "application/octet-stream",
        "x-attachment-name": "paper.pdf",
      },
      body: VALID_PDF,
    });
    expect(noOrigin.status).toBe(403);

    // Unauthenticated upload
    const noAuth = await rawRequest(app.webSocket, {
      method: "POST",
      path: "/api/chat/attachments",
      headers: {
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/octet-stream",
        "x-attachment-name": "paper.pdf",
      },
      body: VALID_PDF,
    });
    expect(noAuth.status).toBe(401);

    // Agent socket refuses upload route (not mounted on agent router -> 404)
    const agentRes = await rawRequest(app.agentSocket, {
      method: "POST",
      path: "/api/chat/attachments",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/octet-stream",
        "x-attachment-name": "paper.pdf",
      },
      body: VALID_PDF,
    });
    expect(agentRes.status).toBe(404);

    // Wrong Content-Type on upload route is refused (415)
    const wrongType = await uploadFile(app, cookie, "paper.pdf", VALID_PDF, {
      "content-type": "application/json",
    });
    expect(wrongType.status).toBe(415);

    // application/octet-stream on a normal JSON route is still refused (415)
    const otherRoute = await rawRequest(app.webSocket, {
      method: "POST",
      path: "/api/sessions",
      headers: {
        cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/octet-stream",
      },
      body: Buffer.from("{}"),
    });
    expect(otherRoute.status).toBe(415);
  });

  it("classifies PDF, images, and UTF-8 text and rejects binary, HTML/SVG disguises, and oversized files", async () => {
    const { app, cookie } = await makeApp();

    const pdf = await uploadFile(app, cookie, "research-paper.pdf", VALID_PDF);
    expect(pdf.status).toBe(201);
    const pdfJson = JSON.parse(pdf.body.toString()) as {
      attachment: {
        id: string;
        kind: string;
        media_type: string;
        name: string;
        size_bytes: number;
      };
    };
    expect(pdfJson.attachment).toMatchObject({
      kind: "pdf",
      media_type: "application/pdf",
      name: "research-paper.pdf",
      size_bytes: VALID_PDF.length,
    });

    const png = await uploadFile(app, cookie, "figure1.png", VALID_PNG);
    expect(png.status).toBe(201);
    expect(JSON.parse(png.body.toString()).attachment).toMatchObject({
      kind: "image",
      media_type: "image/png",
    });

    const txt = await uploadFile(app, cookie, "notes.md", VALID_TEXT);
    expect(txt.status).toBe(201);
    expect(JSON.parse(txt.body.toString()).attachment).toMatchObject({
      kind: "text",
      media_type: "text/plain; charset=utf-8",
    });

    // HTML/SVG uploaded as text is stored as text/plain (never text/html or image/svg+xml)
    const html = await uploadFile(
      app,
      cookie,
      "evil.html",
      Buffer.from("<script>alert(1)</script>"),
    );
    expect(html.status).toBe(201);
    const htmlAtt = JSON.parse(html.body.toString()).attachment as {
      id: string;
      media_type: string;
    };
    expect(htmlAtt.media_type).toBe("text/plain; charset=utf-8");

    // Empty file refused
    const empty = await uploadFile(app, cookie, "empty.txt", Buffer.alloc(0));
    expect(empty.status).toBe(400);

    // Random binary with NUL bytes refused
    const binary = await uploadFile(
      app,
      cookie,
      "prog.bin",
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01]),
    );
    expect([400, 415]).toContain(binary.status);

    // Declared Content-Length over 25 MiB refused with 413
    const tooBig = await rawRequest(app.webSocket, {
      method: "POST",
      path: "/api/chat/attachments",
      headers: {
        cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/octet-stream",
        "content-length": String(CHAT_ATTACHMENT_MAX_FILE_BYTES + 1),
        "x-attachment-name": "huge.pdf",
        connection: "close",
      },
    });
    expect(tooBig.status).toBe(413);

    // Deleting a staged upload removes it from disk and DB
    const del = await app.inject(
      { method: "DELETE", url: `/api/chat/attachments/${htmlAtt.id}`, payload: {} },
      cookie,
    );
    expect(del.statusCode).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: `/api/chat/attachments/${htmlAtt.id}` }, cookie))
        .statusCode,
    ).toBe(404);
  });

  it("enforces the 10 files/message and 100 MiB/chat limits cleanly", async () => {
    const { app, cookie } = await makeApp();
    const ids: string[] = [];
    for (let i = 0; i < CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE + 1; i += 1) {
      const res = await uploadFile(app, cookie, `f${i}.txt`, Buffer.from(`file ${i}`));
      expect(res.status).toBe(201);
      ids.push(JSON.parse(res.body.toString()).attachment.id);
    }
    const startOverCount = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "too many",
          request_id: "11111111-1111-4111-8111-111111111111",
          attachment_ids: ids,
        },
      },
      cookie,
    );
    expect(startOverCount.statusCode).toBe(400);

    // Start a real chat with 1 file, then seed DB byte usage near 100 MiB to verify 100 MiB cap
    const startOk = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "ok",
          request_id: "22222222-2222-4222-8222-222222222222",
          attachment_ids: [ids[0]],
        },
      },
      cookie,
    );
    expect(startOk.statusCode).toBe(201);
    const sessionId = (startOk.json() as { session: { id: string } }).session.id;

    // Simulate existing chat already at CHAT_ATTACHMENT_MAX_CHAT_BYTES - 2 bytes
    app.server.db
      .prepare("UPDATE chat_attachments SET size_bytes = ? WHERE id = ?")
      .run(CHAT_ATTACHMENT_MAX_CHAT_BYTES - 2, ids[0]);

    const sendOverBytes = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${sessionId}/messages`,
        payload: { text: "more", attachment_ids: [ids[1]] },
      },
      cookie,
    );
    expect(sendOverBytes.statusCode).toBe(413);
  });

  it("keeps new chat exactly-once semantics across broker failure and retry, serves safe download headers, audits no filenames, and cleans up with confirmation", async () => {
    const { app, cookie } = await makeApp();
    const secretName = "hostile-<script>-paper-SECRET_NAME_CHECK.pdf";
    const upPdf = await uploadFile(app, cookie, secretName, VALID_PDF);
    expect(upPdf.status).toBe(201);
    const pdfAtt = JSON.parse(upPdf.body.toString()).attachment as { id: string };

    const upPng = await uploadFile(app, cookie, "chart.png", VALID_PNG);
    expect(upPng.status).toBe(201);
    const pngAtt = JSON.parse(upPng.body.toString()).attachment as { id: string };

    // Fail the first broker putAttachment call so new chat does NOT start runner without files
    app.clones.runner.putAttachment.mockRejectedValueOnce(new AgentctlError("broker down"));

    const requestId = "33333333-3333-4333-8333-333333333333";
    const firstTry = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "",
          request_id: requestId,
          attachment_ids: [pdfAtt.id, pngAtt.id],
        },
      },
      cookie,
    );
    expect(firstTry.statusCode).toBe(502);
    expect(app.chat.processes).toHaveLength(0);

    // Retry with the exact same request_id succeeds, stores files, starts runner, sends opening ONCE
    const secondTry = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "",
          request_id: requestId,
          attachment_ids: [pdfAtt.id, pngAtt.id],
        },
      },
      cookie,
    );
    expect(secondTry.statusCode).toBe(201);
    const session = (secondTry.json() as { session: { id: string; title: string } }).session;
    // Empty message falls back to first attachment name for title
    expect(session.title).toContain("hostile-");
    expect(app.chat.processes).toHaveLength(1);

    // Wait for opening turn to be written to runner
    await vi.waitFor(() => {
      expect(app.chat.last.sent("user_message")).toHaveLength(1);
    });
    const sent = app.chat.last.sent("user_message")[0] as { text: string; images?: string[] };
    expect(sent.text).toContain(`${CHAT_ATTACHMENTS_ROOT}/${session.id}/${pdfAtt.id}.pdf`);
    expect(sent.text).toContain(`${CHAT_ATTACHMENTS_ROOT}/${session.id}/${pngAtt.id}.png`);
    expect(sent.text).toContain(secretName);
    expect(sent.images).toEqual([`${CHAT_ATTACHMENTS_ROOT}/${session.id}/${pngAtt.id}.png`]);

    // Third identical retry returns the existing session and does NOT send a second opening message
    const thirdTry = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "",
          request_id: requestId,
          attachment_ids: [pdfAtt.id, pngAtt.id],
        },
      },
      cookie,
    );
    expect([200, 201]).toContain(thirdTry.statusCode);
    expect((thirdTry.json() as { session: { id: string } }).session.id).toBe(session.id);
    expect(app.chat.last.sent("user_message")).toHaveLength(1);

    // Download returns safe headers and exact bytes through the broker
    const dl = await app.inject(
      { method: "GET", url: `/api/chat/attachments/${pdfAtt.id}` },
      cookie,
    );
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    expect(String(dl.headers["content-disposition"])).toMatch(/^attachment; filename="/);
    const csp = dl.headers["content-security-policy"];
    const cspList = Array.isArray(csp) ? csp : [csp];
    expect(cspList).toContain("default-src 'none'; sandbox");
    expect(dl.headers["x-content-type-options"]).toBe("nosniff");
    expect(dl.headers["cache-control"]).toBe("no-store");
    expect(dl.rawPayload.equals(VALID_PDF)).toBe(true);

    // Audit log contains attachment ids/sizes/counts and NEVER the filename
    const auditRows = app.server.db
      .prepare("SELECT action, target, detail FROM audit")
      .all() as Array<{ action: string; target: string | null; detail: string | null }>;
    const joinedAudit = JSON.stringify(auditRows);
    expect(joinedAudit).not.toContain("SECRET_NAME_CHECK");
    expect(auditRows.some((r) => r.action === "chat.attachment_upload")).toBe(true);

    // Send a follow-up message with an attachment on the running chat
    const upTxt = await uploadFile(app, cookie, "appendix.txt", VALID_TEXT);
    const txtAtt = JSON.parse(upTxt.body.toString()).attachment as { id: string };
    // Simulate runner back to idle after opening
    app.chat.last.say({ type: "turn_end", stop_reason: "end_turn" });
    app.chat.last.say({ type: "status", state: "idle" });

    // If broker fails on follow-up, message is not sent and staged file stays intact for retry
    app.clones.runner.putAttachment.mockRejectedValueOnce(new AgentctlError("broker busy"));
    const failedSend = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${session.id}/messages`,
        payload: { text: "Check appendix", attachment_ids: [txtAtt.id] },
      },
      cookie,
    );
    expect(failedSend.statusCode).toBe(502);
    expect(app.chat.last.sent("user_message")).toHaveLength(1);

    const okSend = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${session.id}/messages`,
        payload: { text: "Check appendix", attachment_ids: [txtAtt.id] },
      },
      cookie,
    );
    expect(okSend.statusCode).toBe(201);
    expect(app.chat.last.sent("user_message")).toHaveLength(2);
    expect(String(app.chat.last.sent("user_message")[1]?.["text"])).toContain(
      `${CHAT_ATTACHMENTS_ROOT}/${session.id}/${txtAtt.id}.txt`,
    );

    // Stop the chat before archiving
    const stopRes = await app.inject(
      { method: "POST", url: `/api/sessions/${session.id}/stop`, payload: {} },
      cookie,
    );
    expect(stopRes.statusCode).toBe(200);

    // Archive requires confirmation because attachments exist, records names in transcript, and deletes via broker
    const archiveNeedsConfirm = await app.inject(
      { method: "POST", url: `/api/sessions/${session.id}/cleanup`, payload: {} },
      cookie,
    );
    expect(archiveNeedsConfirm.statusCode).toBe(409);
    expect(JSON.parse(archiveNeedsConfirm.body).error).toMatch(/attached files|confirm/i);

    const archiveConfirmed = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${session.id}/cleanup`,
        payload: { deleteFiles: true },
      },
      cookie,
    );
    expect(archiveConfirmed.statusCode).toBe(200);
    expect(app.clones.runner.deleteAttachments).toHaveBeenCalledWith(session.id, true);
    expect(app.clones.runner.attachments.size).toBe(0);

    // Archived transcript includes attachment names and sizes
    const historyRes = await app.inject({ method: "GET", url: "/api/history" }, cookie);
    const entryId = (historyRes.json() as { entries: Array<{ id: number }> }).entries[0]!.id;
    const transcriptRes = await app.inject(
      { method: "GET", url: `/api/history/${entryId}/transcript` },
      cookie,
    );
    const transcript = (transcriptRes.json() as { transcript: string }).transcript;
    expect(transcript).toContain("chart.png");
    expect(transcript).toContain("appendix.txt");
  });

  it("sweeps unsent staged uploads after 24 hours without touching stored attachments", async () => {
    const { app, cookie } = await makeApp();
    const oldUp = await uploadFile(app, cookie, "abandoned.pdf", VALID_PDF);
    const freshUp = await uploadFile(app, cookie, "fresh.pdf", VALID_PDF);
    const oldId = JSON.parse(oldUp.body.toString()).attachment.id as string;
    const freshId = JSON.parse(freshUp.body.toString()).attachment.id as string;

    const expiredAt = new Date(Date.now() - CHAT_ATTACHMENT_TTL_MS - 60_000).toISOString();
    app.server.db
      .prepare("UPDATE chat_attachments SET created_at = ? WHERE id = ?")
      .run(expiredAt, oldId);

    const stagedOldPath = join(app.dataDir, "uploads", `${oldId}.pdf`);
    const stagedFreshPath = join(app.dataDir, "uploads", `${freshId}.pdf`);
    expect(existsSync(stagedOldPath)).toBe(true);
    expect(existsSync(stagedFreshPath)).toBe(true);

    const svc = new ChatAttachmentService({
      db: app.server.db,
      audit: createAudit({ db: app.server.db, logger: app.server.app.log }),
      agentctl: app.clones.runner,
      uploadsDir: join(app.dataDir, "uploads"),
    });
    expect(await svc.sweepExpiredStaged()).toBe(1);

    // A claim that a stop interrupted is freed, so the file can be sent or removed again
    const status = (): unknown =>
      app.server.db
        .prepare("SELECT status FROM chat_attachments WHERE id = ?")
        .pluck()
        .get(freshId);
    app.server.db
      .prepare("UPDATE chat_attachments SET status = 'committing' WHERE id = ?")
      .run(freshId);
    svc.releaseInterrupted();
    expect(status()).toBe("staged");

    expect(existsSync(stagedOldPath)).toBe(false);
    expect(existsSync(stagedFreshPath)).toBe(true);
    expect(
      (await app.inject({ method: "GET", url: `/api/chat/attachments/${oldId}` }, cookie))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: `/api/chat/attachments/${freshId}` }, cookie))
        .statusCode,
    ).toBe(200);
  });

  it("stores attachments outside the working directory so repositories stay clean", async () => {
    const { app, cookie } = await makeApp();
    const dir = makeTempDir();
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, "README.md"), "repo");

    const up = await uploadFile(app, cookie, "diagram.png", VALID_PNG);
    const attId = JSON.parse(up.body.toString()).attachment.id as string;
    const start = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        payload: {
          source: "general",
          provider: "claude-chat",
          model: "sonnet",
          effort: null,
          message: "Look at this diagram",
          request_id: "44444444-4444-4444-8444-444444444444",
          attachment_ids: [attId],
        },
      },
      cookie,
    );
    expect(start.statusCode).toBe(201);
    const sid = (start.json() as { session: { id: string } }).session.id;
    expect(app.clones.runner.attachments.has(`${sid}/${attId}.png`)).toBe(true);
  });
});

describe("attachments of a chat in a project", () => {
  it("go to the agent with the first message, and are deleted on confirmation alone", async () => {
    const { app, cookie } = await makeApp();
    const post = (url: string, payload: object) =>
      app.inject({ method: "POST", url, payload }, cookie);
    const made = await post("/api/projects", { repo: "o/r" });
    const upload = await uploadFile(app, cookie, "notes.txt", VALID_TEXT);
    const { id } = JSON.parse(upload.body.toString()).attachment as { id: string };
    const start = await post("/api/sessions", {
      source: "general",
      provider: "claude-chat",
      model: "sonnet",
      effort: null,
      message: "",
      request_id: "77777777-7777-4777-8777-777777777777",
      attachment_ids: [id],
      project_id: made.json().project.id,
    });
    expect(start.statusCode, start.body).toBe(201);
    const session = start.json().session;
    expect(session).toMatchObject({ title: "notes.txt", project: { repo: "o/r" } });
    expect(app.clones.runner.putAttachment).toHaveBeenCalledOnce();
    expect(JSON.stringify(app.chat.last.sent("user_message"))).toContain(CHAT_ATTACHMENTS_ROOT);
    expect(app.chat.last.dir).toBe("/srv/agent/oss-contrib/o__r");

    const cleanup = `/api/sessions/${session.id}/cleanup`;
    expect((await post(cleanup, { stopFirst: true })).statusCode).toBe(409);
    expect((await post(cleanup, { deleteFiles: true })).statusCode).toBe(200);
    expect(app.clones.runner.attachments.size).toBe(0);
    expect(app.clones.runner.deleteScratch).not.toHaveBeenCalled();
    expect(app.clones.runner.removeFolder).not.toHaveBeenCalled();
  });
});
