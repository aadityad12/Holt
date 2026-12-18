import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applierApplicationSchema,
  applierIndexSchema,
  applierRunSchema,
  type ApplierDraft,
} from "@holt/shared";
import type { InjectOptions } from "fastify";
import { expect, it, vi } from "vitest";
import { startFullApp } from "./boundaries/full-app.js";
import { ContextLibrary } from "../src/applier/library.js";
import { makeTempDir } from "./helpers.js";

const API = "/api/applier";
const DOCUMENT = {
  name: "glass orchard.md",
  text: "# Glass orchard\nBuilt a wind-powered seed sorter.",
};
const APPLICATION = {
  company: "Brindle Comet Cartography",
  role: "Cloud Orchard Technician",
  date: "2026-12-17",
  posting: "Maintain a floating orchard. Experience sorting cloud seeds preferred.",
};
const DRAFT: ApplierDraft = {
  resume:
    "# Quarry Finch\n\n## Projects\n\n- Designed the **cloud seed sorter**.\n- Calibrated the spring gauge.",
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
  const start = async () => {
    const response = await inject("POST", `${path}/runs`, { provider: "orchard" });
    expect(response.statusCode).toBe(202);
    return applierRunSchema.parse(response.json());
  };
  const finish = async (draft: ApplierDraft, { cleaned = true } = {}) => {
    const runner = app.chat.last;
    runner.say({ type: "document_result", text: JSON.stringify(draft) });
    if (cleaned) runner.say({ type: "document_cleaned" });
    runner.exit(0);
    return vi.waitFor(async () => {
      const result = await detail();
      expect(result.latest_run?.state).toBe(cleaned ? "completed" : "failed");
      return result;
    });
  };
  return { app, inject, initial, path, detail, start, finish };
}

it("runs the selected fake provider on pasted text and context and stores all three outputs as version 1", async () => {
  const { app, inject, initial, path, start, finish } = await fixture();
  expect(initial.versions).toEqual([]);
  const list = applierIndexSchema.parse((await inject("GET", "")).json());
  expect(list.providers).toContain("orchard");
  expect(list.providers).not.toContain("unsafe-profile");

  await start();
  expect((await inject("POST", `${path}/runs`, { provider: "orchard" })).statusCode).toBe(409);
  expect(app.chat.last.config).toMatchObject({
    mode: "document",
    args: ["--model", "fictional-model"],
  });
  expect(app.chat.last.dir).toBeNull();
  expect(app.chat.last.sent("document_request")).toEqual([
    expect.objectContaining({
      files: [
        { name: "posting.md", text: expect.stringContaining(APPLICATION.posting) },
        { name: `context/${DOCUMENT.name}`, text: DOCUMENT.text },
      ],
    }),
  ]);
  const application = await finish(DRAFT);
  expect(application.versions).toEqual([
    expect.objectContaining({
      ...DRAFT,
      source: "agent",
      version: 1,
      missing_documents: [],
    }),
  ]);
  expect(app.chat.last.stopped).toBe(true);
  expect(app.github).not.toHaveBeenCalled();

  const audit = app.audit().filter((row) => row.action.startsWith("applier."));
  expect(audit.map((row) => row.action)).toEqual([
    "applier.context.save",
    "applier.application.create",
    "applier.run.start",
    "applier.run.finish",
  ]);
  expect(audit[0]?.target).toMatch(/^[0-9a-f]{64}$/);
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
    (await inject("PUT", "/context", { name: missing, text: "Added after the draft." })).statusCode,
  ).toBe(200);
  expect((await inject("DELETE", "/context", { name: DOCUMENT.name })).statusCode).toBe(200);
  expect((await detail()).versions[0]?.missing_documents).toEqual([DOCUMENT.name, missing]);
});

it("appends an owner edit as version 2, keeps version 1, and exports each artifact locally", async () => {
  const { inject, path, start, finish } = await fixture();
  await start();
  await finish(DRAFT);
  const response = await inject("POST", `${path}/versions`, {
    ...DRAFT,
    resume:
      "# Quarry Finch\n\nDesigned the cloud seed sorter.\n\n![Sky](https://orchard.invalid/tracker.png)",
  });
  expect(response.statusCode).toBe(201);
  const edited = applierApplicationSchema.parse(response.json());
  expect(edited.versions.map(({ version, source }) => ({ version, source }))).toEqual([
    { version: 2, source: "owner" },
    { version: 1, source: "agent" },
  ]);
  expect(edited.versions[1]?.resume).toBe(DRAFT.resume);
  expect((await inject("PATCH", path, { status: "sent" })).json()).toMatchObject({
    status: "sent",
  });
  expect((await inject("PATCH", path, { status: "closed" })).json()).toMatchObject({
    status: "closed",
  });

  const md = await inject("GET", `${path}/versions/1/resume/md`);
  expect(md.body).toBe(DRAFT.resume);
  expect(md.headers["cache-control"]).toContain("no-store");
  expect(md.headers["content-disposition"]).toBe('attachment; filename="resume-v1.md"');
  for (const part of ["resume", "cover_letter"]) {
    const pdf = await inject("GET", `${path}/versions/2/${part}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["cache-control"]).toContain("no-store");
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.rawPayload.toString()).not.toContain("/URI");
  }
});

it("requires the broker's cleanup acknowledgement before saving a draft and allows retry", async () => {
  const { start, finish } = await fixture();
  await start();
  expect((await finish(DRAFT, { cleaned: false })).versions).toEqual([]);
  await start();
  expect((await finish(DRAFT)).versions[0]?.version).toBe(1);
});

it("keeps an owner-only on-disk library and refuses to read links and non-library files", () => {
  const dir = join(makeTempDir(), "applier-context");
  const library = new ContextLibrary(dir);
  expect(library.save(DOCUMENT)).toBe(true);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, DOCUMENT.name)).mode & 0o777).toBe(0o600);
  const offline = join(dir, "field-notes.md");
  writeFileSync(offline, "Tested the cloud seed sorter.", { mode: 0o644 });
  symlinkSync(offline, join(dir, "linked.md"));
  mkdirSync(join(dir, "folder.md"));
  writeFileSync(join(dir, "private.txt"), "Not Markdown.");
  expect(library.read().map(({ name }) => name)).toEqual(["field-notes.md", DOCUMENT.name]);
  expect(statSync(offline).mode & 0o777).toBe(0o600);
  expect(() => library.save({ name: "../outside.md", text: "No." })).toThrow();
});
