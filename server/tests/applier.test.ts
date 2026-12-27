import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  APPLIER_PROFILE_FILE_BYTES,
  applierApplicationSchema,
  applierContextSchema,
  applierIndexSchema,
  usageResponseSchema,
  type ApplierDraft,
} from "@holt/shared";
import type { InjectOptions } from "fastify";
import PDFDocument from "pdfkit";
import { afterEach, expect, it, vi } from "vitest";
import { startFullApp } from "./boundaries/full-app.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { Applier } from "../src/applier/applier.js";
import { jsonObjects } from "../src/applier/json.js";
import { BUILT_IN_TEMPLATES } from "../src/applier/latex/samples.js";
import { ContextLibrary } from "../src/applier/library.js";
import { fontRuns, registerFonts, renderApplierPdf } from "../src/applier/pdf.js";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import {
  DOCUMENT_REQUEST_LIMIT,
  DocumentRunError,
  PrivateDocumentSessions,
} from "../src/sessions/private-documents.js";
import { loadProviders } from "../src/sessions/providers.js";
import { parsePriceCatalog } from "../src/usage/prices.js";
import { makeTempDir } from "./helpers.js";
import { noPages } from "./applier-helpers.js";
import { FakeLatexCompiler } from "./latex-helpers.js";

afterEach(() => {
  vi.useRealTimers();
});

const API = "/api/applier";
const DOCUMENT = {
  name: "glass orchard.md",
  text: "# Glass orchard\nBuilt a wind-powered seed sorter.",
  use: "about" as const,
};
const CHOICE = { provider: "orchard", model: "fictional-model", effort: null };
const SCORE = {
  requirements: [{ text: "Seed sorting", kind: "must", mark: "met", proof: "seed sorter" }],
};
const APPLICATION = {
  company: "Brindle Comet Cartography",
  role: "Cloud Orchard Technician",
  date: "2026-12-17",
  posting: "Maintain a floating orchard. Experience sorting cloud seeds preferred.",
};
const DRAFT: ApplierDraft = {
  resume: [
    "\\cvHeader{Quarry Finch}{}",
    "\\section{Projects}",
    "\\begin{itemize}",
    "  \\item Designed the \\textbf{cloud seed sorter}.",
    "  \\item Calibrated the spring gauge.",
    "\\end{itemize}",
  ].join("\n"),
  cover_letter:
    "Hello Brindle Comet Cartography,\n\nI would enjoy helping tend your floating orchard.",
  choices: [
    {
      document: DOCUMENT.name,
      item: "Seed sorter",
      reason: "The posting asks for seed sorting experience.",
    },
  ],
};

async function fixture() {
  const profile = { prompt: "", supports_read_only: false, read_only_args: [] };
  const app = await startFullApp({
    priceCatalog: parsePriceCatalog(`
schema = 1
version = 1
[[model]]
provider = "claude"
id = "fictional-model"
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 2.0
output_per_mtok = 10.0
cache_read_per_mtok = 0.1
cache_write_5m_per_mtok = 2.5
cache_write_1h_per_mtok = 4.0
source = "https://example.invalid/orchard"
checked = "2026-12-17"
`),
    providers: {
      orchard: { ...profile, argv: ["claude", "--model=fictional-model"] },
      "unsafe-profile": { ...profile, argv: ["claude", "--debug-file", "/tmp/runner.log"] },
    },
  });
  const { cookie } = await app.pair();
  const inject = (
    method: NonNullable<InjectOptions["method"]>,
    path: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({ method, url: API + path, ...(payload === undefined ? {} : { payload }) }, cookie);

  expect((await inject("PUT", "/context", DOCUMENT)).statusCode).toBe(200);
  const created = await inject("POST", "/applications", APPLICATION);
  expect(created.statusCode).toBe(201);
  const initial = applierApplicationSchema.parse(created.json());
  const path = `/applications/${initial.id}`;
  const detail = async () => applierApplicationSchema.parse((await inject("GET", path)).json());
  /** Starts a run, answers its scoring step and leaves it waiting for the draft. */
  const start = async () => {
    const before = app.chat.processes.length;
    const waitFor = (count: number) =>
      vi.waitFor(() => {
        expect(app.chat.processes).toHaveLength(before + count);
        expect(app.chat.last.sent("document_request")).toHaveLength(1);
      });
    const response = await inject("POST", `${path}/runs`, { choice: CHOICE, anyway: true });
    expect(response.statusCode).toBe(202);
    await waitFor(1);
    app.chat.last.say({ type: "document_result", text: JSON.stringify(SCORE) });
    app.chat.last.say({ type: "document_cleaned" });
    app.chat.last.exit(0);
    await waitFor(2);
  };
  const finish = async (
    draft: ApplierDraft | string,
    {
      cleaned = true,
      usage,
      code = 0,
      state = cleaned && code === 0 ? "completed" : "failed",
    }: { cleaned?: boolean; usage?: object; code?: number; state?: string } = {},
  ) => {
    const runner = app.chat.last;
    if (usage !== undefined) runner.say(usage);
    runner.say({
      type: "document_result",
      text: typeof draft === "string" ? draft : JSON.stringify(draft),
    });
    if (cleaned) runner.say({ type: "document_cleaned" });
    runner.exit(code);
    return vi.waitFor(async () => {
      const result = await detail();
      expect(result.latest_run?.state).toBe(state);
      return result;
    });
  };
  const library = join(app.dataDir, "applier-context");
  return { app, cookie, inject, initial, path, detail, start, finish, library };
}

it("meters a fake provider draft once when its final result is replayed", async () => {
  const { app, cookie, start, finish } = await fixture();
  const usage = {
    type: "document_usage",
    session_id: "12345678-1234-4000-8000-123456789abc",
    usage: { service_tier: "standard", input_tokens: 3000, output_tokens: 600 },
    modelUsage: {
      "fictional-model": {
        inputTokens: 3000,
        outputTokens: 600,
        thinkingTokens: 100,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 300,
        cacheCreationEphemeral5mInputTokens: 200,
        cacheCreationEphemeral1hInputTokens: 100,
        webSearchRequests: 0,
        costUSD: 999,
      },
    },
  };
  const counts = {
    app: "applier",
    input_tokens: 3000,
    output_tokens: 500,
    reasoning_tokens: 100,
    cache_read_tokens: 500,
    cache_write_5m_tokens: 200,
    cache_write_1h_tokens: 100,
    web_search_requests: 0,
  };
  const rows = () => app.server.db.prepare("SELECT * FROM usage_events").all();

  await start();
  const privateAnswer = "Private fixture answer";
  await finish(DRAFT, {
    usage: {
      ...usage,
      result: privateAnswer,
      modelUsage: {
        ...usage.modelUsage,
        "invalid-model": { ...usage.modelUsage["fictional-model"], outputTokens: -1 },
      },
    },
  });
  expect(rows()).toEqual([
    expect.objectContaining({
      ...counts,
      provider: "claude",
      model: "fictional-model",
      session_id: null,
      cache_split_assumed: 0,
    }),
  ]);
  await start();
  await finish(DRAFT, { usage });
  expect(rows()).toHaveLength(1);

  const response = await app.inject({ method: "GET", url: "/api/usage" }, cookie);
  expect(response.statusCode).toBe(200);
  const summary = usageResponseSchema.parse(response.json());
  expect(summary.by_app).toEqual([
    expect.objectContaining({ ...counts, total_tokens: 4400, cost_usd: 0.01295, known_count: 1 }),
  ]);
  // The Projects and Keys tab files it under the app, as the CSV export does.
  expect(summary.by_key).toEqual([
    expect.objectContaining({ key: null, label: "applier", total_tokens: 4400 }),
  ]);
  expect(summary.by_project).toEqual([
    expect.objectContaining({ project: "applier", total_tokens: 4400 }),
  ]);
  const byKey = await app.inject({ method: "GET", url: "/api/usage.csv?group=key" }, cookie);
  expect(byKey.body.trimEnd().split("\n").at(-1)).toMatch(/^,,applier,.*,applier$/);

  for (const group of ["events", "app", "model"]) {
    const csv = await app.inject({ method: "GET", url: `/api/usage.csv?group=${group}` }, cookie);
    expect(csv.statusCode).toBe(200);
    const [, header, ...records] = csv.body.trimEnd().split("\n");
    expect(header).toMatch(/,app$/);
    expect(records).toEqual([expect.stringMatching(/,0\.01295,known,applier$/)]);
  }

  const metrics = await app.inject({ method: "GET", url: "/metrics" }, cookie);
  expect(metrics.statusCode).toBe(200);
  expect(metrics.body).toContain(
    'holt_usage_tokens_total{provider="claude",model="fictional-model",type="input"} 3000\n',
  );
  const diagnostics =
    JSON.stringify({ rows: rows(), audit: app.audit() }) + app.logs() + metrics.body;
  for (const text of [
    DOCUMENT.name,
    ...DOCUMENT.text.split("\n"),
    APPLICATION.posting,
    APPLICATION.company,
    "Calibrated the spring gauge.",
    "I would enjoy helping tend your floating orchard.",
    privateAnswer,
  ]) {
    expect(diagnostics).not.toContain(text);
  }

  const freshSession = "12345678-1234-4000-8000-123456789abd";
  await start();
  await finish(DRAFT, {
    usage: {
      ...usage,
      session_id: freshSession,
      usage: { service_tier: null },
      modelUsage: {
        "fictional-model": {
          inputTokens: 3000,
          outputTokens: 600,
          cacheReadInputTokens: 500,
          cacheCreationInputTokens: 300,
          webSearchRequests: 0,
        },
      },
    },
  });
  expect(rows()).toHaveLength(2);
  expect(rows()).toContainEqual(
    expect.objectContaining({
      ...counts,
      native_session_id: freshSession,
      service_tier: "standard",
      cache_write_5m_tokens: 300,
      cache_write_1h_tokens: 0,
      cache_split_assumed: 1,
      output_tokens: 600,
      reasoning_tokens: 0,
    }),
  );

  // A single-model run takes the cache lifetimes from the result's aggregate split.
  const splitSession = "12345678-1234-4000-8000-123456789abe";
  await start();
  await finish(DRAFT, {
    usage: {
      type: "document_usage",
      session_id: splitSession,
      usage: {
        service_tier: "standard",
        cache_creation: { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 180 },
      },
      modelUsage: {
        "fictional-model": {
          inputTokens: 40,
          outputTokens: 7,
          thinkingTokens: 9,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 300,
        },
      },
    },
  });
  expect(rows()).toHaveLength(3);
  expect(rows()).toContainEqual(
    expect.objectContaining({
      app: "applier",
      native_session_id: splitSession,
      input_tokens: 40,
      output_tokens: 7,
      reasoning_tokens: 9,
      cache_write_5m_tokens: 120,
      cache_write_1h_tokens: 180,
      cache_split_assumed: 0,
      web_search_requests: 0,
    }),
  );
});

it("runs the selected fake provider on pasted text and context and stores all three outputs as version 1", async () => {
  const { app, cookie, inject, initial, path, start, finish } = await fixture();
  expect(initial.versions).toEqual([]);
  const list = applierIndexSchema.parse((await inject("GET", "")).json());
  const providers = list.models.map(({ provider }) => provider);
  expect(providers).toContain("orchard");
  expect(providers).not.toContain("unsafe-profile");

  await start();
  expect((await inject("POST", `${path}/runs`, { choice: CHOICE })).statusCode).toBe(409);
  expect(app.chat.last.config).toMatchObject({
    mode: "document",
    args: ["--model", "fictional-model"],
  });
  expect(app.chat.last.dir).toBeNull();
  expect(app.chat.last.sent("document_request")).toEqual([
    expect.objectContaining({
      files: [
        { name: "posting.md", text: expect.stringContaining(APPLICATION.posting) },
        { name: "exact-facts.md", text: expect.stringContaining("Degree: not given") },
        { name: `about/${DOCUMENT.name}`, text: DOCUMENT.text },
        { name: "templates/resume.tex.md", text: BUILT_IN_TEMPLATES.resume },
        { name: "templates/cover_letter.tex.md", text: BUILT_IN_TEMPLATES.cover_letter },
        { name: "requirements.md", text: "- Seed sorting (must have: met)" },
      ],
      output_schema: expect.objectContaining({ type: "object" }),
    }),
  ]);
  const application = await finish(DRAFT);
  expect(application.versions).toEqual([
    expect.objectContaining({
      resume: expect.stringContaining(DRAFT.resume),
      cover_letter: expect.stringContaining(DRAFT.cover_letter),
      choices: DRAFT.choices,
      format: "latex",
      source: "agent",
      version: 1,
      missing_documents: [],
    }),
  ]);
  expect(app.chat.last.stopped).toBe(true);
  expect(app.github).not.toHaveBeenCalled();

  // The web shows the Applier link from this list (its credential check is what calls GitHub).
  const status = await app.inject({ method: "GET", url: "/api/status" }, cookie);
  expect(status.json()).toMatchObject({ apps: ["applier"] });

  const audit = app.audit().filter((row) => row.action.startsWith("applier."));
  expect(audit.map((row) => row.action)).toEqual([
    "applier.context.save",
    "applier.application.create",
    "applier.run.start",
    "applier.run.finish",
  ]);
  // A keyed digest: an unkeyed hash of a short filename could be reversed by guessing.
  expect(audit[0]?.target).toMatch(/^[0-9a-f]{64}$/);
  expect(audit[0]?.target).not.toBe(createHash("sha256").update(DOCUMENT.name).digest("hex"));
  const key = join(app.dataDir, "applier-audit.key");
  expect(statSync(key).mode & 0o777).toBe(0o600);
  expect(readFileSync(key)).toHaveLength(32);
  // The key is linked into place from a temporary file, which must not be left behind.
  expect(readdirSync(app.dataDir).filter((name) => name.startsWith(".applier-audit.key"))).toEqual(
    [],
  );
  const diagnostics = JSON.stringify(audit) + app.logs();
  for (const text of [
    DOCUMENT.text,
    DOCUMENT.name,
    APPLICATION.posting,
    APPLICATION.company,
    DRAFT.resume,
    DRAFT.cover_letter,
  ]) {
    expect(diagnostics).not.toContain(text);
  }
});

it("flags citations outside the run snapshot and citations to a file removed from the library", async () => {
  const { inject, start, finish, detail } = await fixture();
  await start();
  const missing = "imaginary proof.md";
  const application = await finish({
    ...DRAFT,
    choices: [
      ...DRAFT.choices,
      { document: missing, item: "Bogus item", reason: "Unknown source." },
    ],
  });
  expect(application.versions[0]?.missing_documents).toEqual([missing]);
  expect(
    (
      await inject("PUT", "/context", {
        name: missing,
        text: "Added after the draft.",
        use: "about",
      })
    ).statusCode,
  ).toBe(200);
  expect((await inject("DELETE", "/context", { name: DOCUMENT.name })).statusCode).toBe(200);
  expect((await detail()).versions[0]?.missing_documents).toEqual([DOCUMENT.name, missing]);
});

it("keeps the Markdown versions of before readable and downloadable, and not editable", async () => {
  const { app, inject, path, initial, detail } = await fixture();
  const resume =
    "# Quarry Finch\n\nDesigned the **cloud seed sorter**.\n\n![Sky](https://orchard.invalid/tracker.png)";
  app.server.db
    .prepare(
      "INSERT INTO applier_versions (application_id, version, created_at, source, resume, cover_letter, " +
        "choices, source_documents, format) VALUES (?, 1, '2026-12-01T10:00:00.000Z', 'owner', ?, ?, '[]', '[]', 'markdown')",
    )
    .run(initial.id, resume, "Dear orchard");
  expect((await detail()).versions).toMatchObject([
    { format: "markdown", resume, pdfs: { resume: { pages: null, error: null } } },
  ]);

  const md = await inject("GET", `${path}/versions/1/resume/md`);
  expect(md.body).toBe(resume);
  expect(md.headers["cache-control"]).toContain("no-store");
  expect(md.headers["content-disposition"]).toBe(
    'attachment; filename="brindle-comet-cartography-cloud-orchard-technician-resume-v1.md"',
  );
  for (const part of ["resume", "cover_letter"]) {
    const pdf = await inject("GET", `${path}/versions/1/${part}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["cache-control"]).toContain("no-store");
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.rawPayload.toString()).not.toContain("/URI");
  }
  expect((await inject("GET", `${path}/versions/1/resume/tex`)).statusCode).toBe(404);
  for (const to of ["versions", "compile"]) {
    const edit = { version: 1, part: "resume", source: "# Other" };
    expect((await inject("POST", `${path}/${to}`, edit)).statusCode).toBe(404);
  }
  expect(app.latex.sources).toEqual([]);
});

it("requires the broker's cleanup acknowledgement before saving a draft and allows retry", async () => {
  const { start, finish } = await fixture();
  await start();
  const failed = await finish(DRAFT, { cleaned: false });
  expect(failed.versions).toEqual([]);
  expect(failed.latest_run?.reason).toBe("cleanup_unconfirmed");
  await start();
  const completed = await finish(DRAFT);
  expect(completed.versions[0]?.version).toBe(1);
  expect(completed.latest_run?.reason).toBeNull();
});

it("stores a reason code, never output, for provider and parse failures", async () => {
  const { app, start, finish } = await fixture();
  await start();
  expect((await finish(DRAFT, { code: 1 })).latest_run?.reason).toBe("provider");
  await start();
  const unparsable = "Private fixture reply with no draft in it";
  const failed = await finish(unparsable, { state: "failed" });
  expect(failed.latest_run?.reason).toBe("parse");
  expect(JSON.stringify(app.audit()) + app.logs()).not.toContain(unparsable);
});

it("accepts a draft wrapped in prose or a code fence", async () => {
  const { start, finish } = await fixture();
  await start();
  const fenced = `Here is the draft you asked for:\n\n\x60\x60\x60json\n${JSON.stringify(DRAFT, null, 2)}\n\x60\x60\x60\nGood luck {with it}.`;
  expect((await finish(fenced)).versions[0]).toMatchObject({
    resume: expect.stringContaining(DRAFT.resume),
    version: 1,
  });
  await start();
  const prose = `{"note": "not a draft"} Then the answer: ${JSON.stringify(DRAFT)} -- done`;
  expect((await finish(prose)).versions[0]).toMatchObject({ version: 2 });
});

it("finds outermost JSON objects in a reply without evaluating anything", () => {
  const objects = (text: string) => [...jsonObjects(text)];
  expect(objects('noise {"a": {"b": "}"}} tail {"c": 1}')).toEqual([{ a: { b: "}" } }, { c: 1 }]);
  expect(objects('{broken {"d": "\\"{"} [1]')).toEqual([{ d: '"{' }]);
  expect(objects("```json\n[1, 2]\n```")).toEqual([]);
  expect(objects('{"open": ')).toEqual([]);
  expect(objects("{}".repeat(100))).toHaveLength(64);
});

it("flags unusable library files one by one, lets the owner remove them, and refuses drafts until then", async () => {
  const { inject, path, start, library } = await fixture();
  writeFileSync(join(library, "huge.md"), "a".repeat(APPLIER_PROFILE_FILE_BYTES + 1), {
    mode: 0o600,
  });
  writeFileSync(join(library, "latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]), { mode: 0o600 });
  writeFileSync(join(library, "linked.md"), "Shared fictional notes.", { mode: 0o600 });
  linkSync(join(library, "linked.md"), join(makeTempDir(), "second-name"));
  const context = async () => applierContextSchema.parse((await inject("GET", "/context")).json());
  expect((await context()).documents).toEqual([
    DOCUMENT,
    { name: "huge.md", error: "too_large", use: "about" },
    { name: "latin1.md", error: "not_utf8", use: "about" },
    { name: "linked.md", error: "unsafe", use: "about" },
  ]);
  const refused = await inject("POST", `${path}/runs`, { choice: CHOICE });
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toEqual({ error: "context_invalid" });

  for (const name of ["huge.md", "latin1.md", "linked.md"]) {
    expect((await inject("DELETE", "/context", { name })).statusCode).toBe(200);
  }
  expect((await context()).documents).toEqual([DOCUMENT]);
  await start();
});

it("flags files beyond the library limit as too many", () => {
  const dir = join(makeTempDir(), "applier-context");
  const library = new ContextLibrary(dir);
  for (let index = 0; index < 32; index += 1) {
    expect(
      library.save({ name: `note ${String(index).padStart(2, "0")}.md`, text: "Fictional." }),
    ).toBe(true);
  }
  expect(library.save({ name: "one more.md", text: "Refused." })).toBe(false);
  writeFileSync(join(dir, "zz overflow.md"), "Placed by hand.", { mode: 0o600 });
  const entries = library.read();
  expect(entries).toHaveLength(33);
  expect(entries.at(-1)).toEqual({ name: "zz overflow.md", error: "too_many" });
  expect(library.remove("zz overflow.md")).toBe(true);
  expect(library.remove("zz overflow.md")).toBe(false);
});

it("refuses a library too large for one draft and reports its size", async () => {
  const { inject, path, library } = await fixture();
  const chunk = "Fictional orchard log line.\n".repeat(2200);
  for (let index = 0; index < 18; index += 1) {
    writeFileSync(join(library, `log ${index}.md`), chunk, { mode: 0o600 });
  }
  const context = applierContextSchema.parse((await inject("GET", "/context")).json());
  expect(context.documents.every((entry) => "text" in entry)).toBe(true);
  expect(context.size.limit).toBe(DOCUMENT_REQUEST_LIMIT);
  expect(context.size.bytes).toBeGreaterThan(context.size.limit);
  const refused = await inject("POST", `${path}/runs`, { choice: CHOICE });
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toEqual({ error: "context_too_large" });
});

it("records a run that Holt's shutdown ends as interrupted", async () => {
  const dataDir = makeTempDir();
  const db = openDatabase(dataDir);
  migrate(db);
  const launcher = new FakeChatLauncher();
  const sessions = new PrivateDocumentSessions(
    launcher,
    loadProviders({
      orchard: { argv: ["claude"], prompt: "", supports_read_only: false, read_only_args: [] },
    }),
    () => false,
    () => undefined,
  );
  const applier = Applier.open({
    dataDir,
    db,
    sessions,
    latex: new FakeLatexCompiler(),
    readPage: noPages,
    audit: () => ({ ok: false }),
  });
  if (applier === undefined) throw new Error("Applier is migrated");
  expect(applier.saveContext(DOCUMENT, "test")).toBe(true);
  const created = applier.create({ ...APPLICATION, link: null, allow_duplicate: false }, "test");
  if (!("id" in created)) throw new Error("the role is new");
  const { id } = created;
  // No catalog here, so the model is the one the CLI is set to.
  const choice = { provider: "orchard", model: "default", effort: null };
  expect(applier.prepare(id, choice, false, "test")).toBeUndefined();
  await vi.waitFor(() => expect(launcher.last.sent("document_request")).toHaveLength(1));
  expect(sessions.activeCount()).toBe(1);
  await sessions.close();
  await applier.drain();
  expect(applier.get(id)).toMatchObject({
    status: "queued",
    latest_run: { state: "interrupted", reason: "interrupted" },
  });
  db.close();
});

it("ends a document run that outlives its deadline with a timeout reason", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const launcher = new FakeChatLauncher();
  const sessions = new PrivateDocumentSessions(
    launcher,
    loadProviders({
      orchard: { argv: ["claude"], prompt: "", supports_read_only: false, read_only_args: [] },
    }),
    () => false,
    () => undefined,
  );
  const run = sessions.run(
    "orchard",
    { instruction: "Fictional.", files: [{ name: "posting.md", text: "Fictional." }] },
    "applier",
  );
  const outcome = run.catch((error: unknown) => error);
  await vi.waitFor(() => expect(launcher.last.sent("document_request")).toHaveLength(1));
  vi.advanceTimersByTime(5 * 60_000);
  const error = await outcome;
  expect(error).toBeInstanceOf(DocumentRunError);
  expect((error as DocumentRunError).reason).toBe("timeout");
  expect(launcher.last.stopped).toBe(true);
});

it("sets Latin Extended names in the PDF with glyphs from the latin-ext subset", async () => {
  const names = "Łukasz Dvořák, Đorđe Şahin, Ærøskøbing";
  expect(fontRuns("Dvořák", "body")).toEqual([
    { font: "body", text: "Dvo" },
    { font: "body-ext", text: "ř" },
    { font: "body", text: "ák" },
  ]);
  const doc = new PDFDocument();
  registerFonts(doc);
  const missing: string[] = [];
  for (const family of ["body", "heading"] as const) {
    for (const run of fontRuns(names, family)) {
      doc.font(run.font);
      const font = (
        doc as unknown as { _font: { font: { glyphsForString(text: string): { id: number }[] } } }
      )._font.font;
      font.glyphsForString(run.text).forEach((glyph, index) => {
        if (glyph.id === 0) missing.push(`${run.font}:${[...run.text][index] ?? ""}`);
      });
    }
  }
  expect(missing).toEqual([]);
  const pdf = await renderApplierPdf(`# ${names}\n\n- ${names}\n\n${names}`, "Resume");
  expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
});

it("keeps an owner-only on-disk library and refuses to read links and non-library files", () => {
  const dir = join(makeTempDir(), "applier-context");
  const library = new ContextLibrary(dir);
  const file = { name: DOCUMENT.name, text: DOCUMENT.text };
  expect(library.save(file)).toBe(true);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, DOCUMENT.name)).mode & 0o777).toBe(0o600);
  const offline = join(dir, "field-notes.md");
  writeFileSync(offline, "Tested the cloud seed sorter.", { mode: 0o644 });
  symlinkSync(offline, join(dir, "linked.md"));
  mkdirSync(join(dir, "folder.md"));
  writeFileSync(join(dir, "private.txt"), "Not Markdown.");
  expect(library.read()).toEqual([
    { name: "field-notes.md", text: "Tested the cloud seed sorter." },
    file,
  ]);
  expect(statSync(offline).mode & 0o777).toBe(0o600);
  expect(() => library.save({ name: "../outside.md", text: "No." })).toThrow();
});
