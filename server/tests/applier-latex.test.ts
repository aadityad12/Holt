/** Resumes and cover letters in LaTeX: templates, drafts, repairs, PDFs and edits (#121). */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applierCompileResponseSchema, applierContextSchema } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { flagClaims, vocabulary } from "../src/applier/claims.js";
import { BUILT_IN_TEMPLATES } from "../src/applier/latex/samples.js";
import { applyModelOutput, splitDocument } from "../src/applier/latex/template.js";
import { latexText, templateText } from "../src/applier/latex/text.js";
import { SAMPLE_NAMES, sampleText } from "../src/applier/sample-text.js";
import { openDatabase } from "../src/db.js";
import { loadMigrations, migrate } from "../src/migrate.js";
import { ABOUT, CHECK, DRAFT, FACTS, fixture, POSTING, SCORE } from "./applier-helpers.js";
import { makeTempDir } from "./helpers.js";
import { compiled, refused } from "./latex-helpers.js";

const OWN = readFileSync(new URL("fixtures/own-resume.tex", import.meta.url), "utf8");
const { resume: RESUME, cover_letter: LETTER } = BUILT_IN_TEMPLATES;
const layoutOf = (source: string) => splitDocument(source)?.layout;
const built = (template: string, content: string): string => {
  const result = applyModelOutput(template, content);
  if (!result.ok) throw new Error(result.problems[0]?.message);
  return result.source;
};
/** The replies of one part, as a correction gives them. */
const again = (part: "resume" | "cover_letter", content: string = DRAFT[part]) => ({
  [part]: content,
  choices: DRAFT.choices,
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A role with one prepared version. */
async function prepared(over: Partial<{ resume: string; cover_letter: string }> = {}) {
  const holt = await fixture();
  const id = await holt.add();
  await holt.prepare(id);
  const role = await holt.runAll(id, 0, [CHECK, SCORE, { ...DRAFT, ...over }]);
  return { ...holt, id, first: role.versions[0]! };
}
/** Runs Prepare up to the model call that writes the documents, and answers it. */
async function drafted(holt: Fixture, id: string, reply: unknown = DRAFT) {
  await holt.prepare(id);
  holt.answer(await holt.call(0), CHECK);
  holt.answer(await holt.call(1), SCORE);
  holt.answer(await holt.call(2), reply);
}
const fileOf = (holt: Fixture, process: Parameters<Fixture["files"]>[0], name: string) =>
  holt.files(process).find((file) => file.name === name)?.text;

describe("a draft in LaTeX", () => {
  it("is the model's content on the template's own layout, with a PDF of each document", async () => {
    const { first, app, inject, id } = await prepared();
    expect(first).toMatchObject({
      format: "latex",
      pdfs: { resume: { pages: 1, error: null }, cover_letter: { pages: 1, error: null } },
    });
    expect(layoutOf(first.resume)).toBe(layoutOf(RESUME));
    expect(layoutOf(first.cover_letter)).toBe(layoutOf(LETTER));
    expect(first.resume).toContain(DRAFT.resume);
    expect(app.latex.sources).toEqual([first.resume, first.cover_letter]);

    const get = (path: string) => inject("GET", `/applications/${id}/versions/1/${path}`);
    const pdf = await get("cover_letter/pdf");
    expect(pdf.body).toBe("%PDF-1.5 made-up 2");
    expect(pdf.headers).toMatchObject({
      "content-type": "application/pdf",
      "content-disposition":
        'attachment; filename="brindle-comet-cloud-orchard-technician-cover-letter-v1.pdf"',
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    expect((await get("resume/tex")).body).toBe(first.resume);
    expect((await get("resume/tex")).headers["content-disposition"]).toContain("resume-v1.tex");
    expect((await get("resume/txt")).body).toContain("• Built a seed sorter in Python.");
    for (const path of ["resume/md", "resume/synctex", "other/pdf"]) {
      expect((await get(path)).statusCode, path).toBe(404);
    }
    // The role itself says that there is a PDF and never holds it.
    expect((await inject("GET", `/applications/${id}`)).body).not.toContain("made-up 1");
    // It is kept with the SyncTeX file, for going from the page to the source later.
    expect(
      app.server.db.prepare("SELECT version, part, synctex FROM applier_pdfs ORDER BY part").all(),
    ).toEqual([
      { version: 1, part: "cover_letter", synctex: Buffer.from([0x1f, 0x8b, 2]) },
      { version: 1, part: "resume", synctex: Buffer.from([0x1f, 0x8b, 1]) },
    ]);
  });

  it("tells the model the template's own commands, and what the sample is", async () => {
    const holt = await fixture();
    await holt.inject("PUT", "/templates/resume", { name: "mine.tex", source: OWN });
    const id = await holt.add();
    await holt.prepare(id);
    holt.answer(await holt.call(0), CHECK);
    holt.answer(await holt.call(1), SCORE);
    const request = await holt.call(2);
    const instruction = String(request.sent("document_request")[0]?.["instruction"]);
    expect(instruction).toContain("\\resumeSubheading{}{}{}{} ");
    expect(instruction).toContain("It is the applicant's own: take their name");
    expect(instruction).toContain("\\letterHead{}{} \\letterTo{}{}");
    expect(instruction).toContain("Its text is a made-up sample.");
    expect(instruction).toContain("between \\begin{document} and \\end{document}");
    // The template is a file, like the posting, and no part of the instruction.
    expect(instruction).not.toContain("Glass Orchard");
    expect(fileOf(holt, request, "templates/resume.tex.md")).toBe(OWN);
  });

  it("refuses a changed preamble, a layout command and a file read, whatever the reply says", async () => {
    const changed = RESUME.replace("margin=0.7in", "margin=0.2in");
    for (const resume of [
      changed,
      `\\vspace{-20pt}\n${DRAFT.resume}`,
      `${DRAFT.resume}\n\\input{/etc/passwd}`,
    ]) {
      const holt = await fixture();
      const id = await holt.add();
      await drafted(holt, id, { ...DRAFT, resume });
      holt.answer(await holt.call(3), again("resume", resume));
      holt.answer(await holt.call(4), again("resume", resume));
      expect(await holt.ended(id, "failed")).toMatchObject({
        status: "queued",
        versions: [],
        latest_run: { reason: "layout", step: null },
      });
      // Two repairs and no more, and the refused document never reached the compiler.
      expect(holt.app.chat.processes).toHaveLength(5);
      expect(holt.app.latex.sources.every((source) => source.includes("Dear Brindle"))).toBe(true);
      expect(holt.app.server.db.prepare("SELECT * FROM applier_pdfs").all()).toEqual([]);
      expect(holt.app.logs() + JSON.stringify(holt.app.audit())).not.toMatch(/passwd|vspace/);
    }
  });

  it("sends only the refused document back, with its problems and lines", async () => {
    const holt = await fixture();
    const id = await holt.add();
    await drafted(holt, id, { ...DRAFT, resume: `${DRAFT.resume}\nCut waste by 30% in R\\&D` });
    const repair = await holt.call(3);
    await holt.until(id, (role) => expect(role.latest_run?.step).toBe("repair"));
    const attempt = fileOf(holt, repair, "attempt/resume.tex.md")!;
    const line = attempt.split("\n").findIndex((text) => text.startsWith("Cut waste")) + 1;
    expect(fileOf(holt, repair, "problems.md")).toBe(
      [
        "## attempt/resume.tex.md",
        `- Line ${line}: Write \\% for a percent sign. A plain % hides the rest of the line.`,
        "  Cut waste by 30% in R\\&D",
      ].join("\n"),
    );
    expect(holt.files(repair).map(({ name }) => name)).not.toContain("attempt/cover_letter.tex.md");
    expect(repair.sent("document_request")[0]?.["output_schema"]).toMatchObject({
      required: ["resume", "choices"],
    });
    holt.answer(repair, again("resume"));
    const { versions } = await holt.ended(id);
    expect(versions[0]?.resume).toContain(DRAFT.resume);
    expect(versions[0]?.cover_letter).toContain("Dear Brindle Comet");
    expect(holt.app.latex.sources).toHaveLength(2);
  });

  it("repairs a document that does not compile, and saves it without a PDF when that fails", async () => {
    const holt = await fixture();
    const id = await holt.add();
    holt.app.latex.answer = (source, nth) =>
      source.includes("Dear Brindle") ? compiled(nth) : refused("tex", 40 + nth);
    await drafted(holt, id);
    const repair = await holt.call(3);
    expect(fileOf(holt, repair, "problems.md")).toContain("- Line 41: Undefined control sequence.");
    holt.answer(repair, again("resume"));
    holt.answer(await holt.call(4), again("resume"));
    const role = await holt.ended(id);
    expect(holt.app.chat.processes).toHaveLength(5);
    expect(role).toMatchObject({
      status: "ready",
      versions: [
        {
          pdfs: {
            resume: { pages: null, error: { code: "tex", line: 44 } },
            cover_letter: { pages: 1, error: null },
          },
        },
      ],
    });
    expect((await holt.inject("GET", `/applications/${id}/versions/1/resume/pdf`)).statusCode).toBe(
      404,
    );
  });

  it("asks for a shorter resume, never a shorter letter, and saves a long one with its pages", async () => {
    const holt = await fixture();
    const id = await holt.add();
    holt.app.latex.answer = (_, nth) => compiled(nth, 2);
    await drafted(holt, id);
    const repair = await holt.call(3);
    expect(fileOf(holt, repair, "problems.md")).toMatch(/2 pages and must have one/);
    expect(holt.files(repair).map(({ name }) => name)).not.toContain("attempt/cover_letter.tex.md");
    holt.answer(repair, again("resume"));
    // A second reply that is no use does not cost the owner the version that is there.
    holt.answer(await holt.call(4), "Sorry, that is as short as it gets.");
    expect((await holt.ended(id)).versions).toMatchObject([
      { pdfs: { resume: { pages: 2, error: null }, cover_letter: { pages: 2 } } },
    ]);
  });

  it.each(["busy", "unavailable"] as const)(
    "saves without a PDF and spends no repair when the compiler is %s",
    async (code) => {
      const holt = await fixture();
      const id = await holt.add();
      holt.app.latex.answer = () => refused(code, null);
      await drafted(holt, id);
      expect((await holt.ended(id)).versions).toMatchObject([
        { pdfs: { resume: { pages: null, error: { code } }, cover_letter: { error: { code } } } },
      ]);
      expect(holt.app.chat.processes).toHaveLength(3);
    },
  );

  it("can be stopped while it makes a PDF and while it repairs, and keeps nothing", async () => {
    const holt = await fixture();
    const id = await holt.add();
    holt.app.latex.answer = () => new Promise(() => undefined);
    await drafted(holt, id);
    await holt.until(id, (role) => expect(role.latest_run?.step).toBe("pdf"));
    const stop = () => holt.inject("POST", `/applications/${id}/stop`, { kind: "prepare" });
    const stopped = { status: "queued", versions: [], latest_run: { state: "stopped" } };
    expect((await stop()).json()).toMatchObject(stopped);

    holt.app.latex.answer = () => refused();
    await vi.waitFor(async () => expect((await holt.prepare(id)).statusCode).toBe(202));
    holt.answer(await holt.call(3), CHECK);
    holt.answer(await holt.call(4), SCORE);
    holt.answer(await holt.call(5), DRAFT);
    const repair = await holt.call(6);
    expect((await stop()).json()).toMatchObject(stopped);
    await vi.waitFor(() => expect(repair.stopped).toBe(true));
    expect(await holt.get(id)).toMatchObject(stopped);
  });
});

describe("sample text", () => {
  it("is found by its names and by its sentences, and only when the owner does not say it too", () => {
    expect(sampleText(RESUME, [])).toEqual(expect.arrayContaining(["Juniper Marlowe"]));
    for (const name of SAMPLE_NAMES) expect(RESUME + LETTER).toContain(name);
    const letter = (text: string) => built(LETTER, text);
    const copied = "I rebuilt the queue that schedules \\textbf{40 weather balloons}.";
    expect(sampleText(letter(copied), [])).toContain("i rebuilt the queue that schedules 40");
    expect(
      sampleText(letter(copied), ["I rebuilt the queue that schedules 40 weather balloons."]),
    ).toEqual([]);
    expect(sampleText(letter("I live in Fernhollow."), [])).toEqual(["Fernhollow"]);
    expect(sampleText(letter("I live in Fernhollow."), ["Home: Fernhollow, OR"])).toEqual([]);
    // What many letters say is no sample.
    const usual =
      "Dear hiring team, I finish my degree in May 2027 and can start in June. Sincerely";
    expect(sampleText(letter(usual), [])).toEqual([]);
  });

  it("never survives into a version: it is sent back, and then the run fails", async () => {
    const holt = await fixture();
    const id = await holt.add();
    const resume = DRAFT.resume.replace("Built a seed sorter", "Kept Tidewatch up for 200 days");
    await drafted(holt, id, { ...DRAFT, resume });
    const repair = await holt.call(3);
    expect(fileOf(holt, repair, "problems.md")).toContain('"Tidewatch" is sample text');
    holt.answer(repair, again("resume", resume));
    holt.answer(await holt.call(4), again("resume", resume));
    expect(await holt.ended(id, "failed")).toMatchObject({
      versions: [],
      latest_run: { reason: "layout" },
    });
    expect(holt.app.latex.sources.every((source) => !source.includes("Tidewatch"))).toBe(true);
  });
});

describe("compiling on the role page", () => {
  it("makes a new version from changed text, and carries the other document over", async () => {
    const { first, edit, inject, id, app } = await prepared();
    const source = first.resume.replace("Kubernetes", "a laptop");
    const response = applierCompileResponseSchema.parse(
      (await edit(id, "compile", { source: source.replaceAll("\n", "\r\n") })).json(),
    );
    if (!response.ok) throw new Error("it compiles");
    expect(response.version).toBe(2);
    expect(response.application.versions).toMatchObject([
      {
        version: 2,
        source: "owner",
        resume: source,
        cover_letter: first.cover_letter,
        pdfs: { resume: { pages: 1 }, cover_letter: { pages: 1 } },
      },
      { version: 1, resume: first.resume },
    ]);
    const pdf = async (version: number, part: string) =>
      (await inject("GET", `/applications/${id}/versions/${version}/${part}/pdf`)).body;
    expect(await pdf(2, "resume")).toBe("%PDF-1.5 made-up 3");
    expect(await pdf(2, "cover_letter")).toBe(await pdf(1, "cover_letter"));
    // The same text again has its PDF already.
    expect((await edit(id, "compile", { version: 2, source })).json()).toMatchObject({
      ok: true,
      version: 2,
    });
    expect(app.latex.sources).toHaveLength(3);
    expect(app.audit().at(-1)).toMatchObject({
      action: "applier.version.save",
      detail: JSON.stringify({
        version: 2,
        part: "resume",
        bytes: Buffer.byteLength(source),
        pages: 1,
      }),
    });
  });

  it("keeps the previous PDF and stores nothing when it does not compile", async () => {
    const { first, edit, inject, get, id, app } = await prepared();
    app.latex.answer = () => refused("tex", 52);
    const before = await get(id);
    const source = first.resume.replace("\\section{Experience}", "\\sektion{Experience}");
    const response = await edit(id, "compile", { source });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: false,
      error: { code: "tex", message: "Undefined control sequence.", line: 52 },
    });
    expect(await get(id)).toEqual(before);
    expect((await inject("GET", `/applications/${id}/versions/1/resume/pdf`)).body).toBe(
      "%PDF-1.5 made-up 1",
    );
    // The owner can keep the text all the same.
    const kept = await edit(id, "versions", { source });
    expect(kept.statusCode).toBe(201);
    expect(kept.json()).toMatchObject({
      versions: [
        {
          version: 2,
          resume: source,
          pdfs: { resume: { pages: null, error: null }, cover_letter: { pages: 1 } },
        },
        { version: 1 },
      ],
    });
  });

  it("gives a version without a PDF the one it lacks, and no new version", async () => {
    const holt = await fixture();
    const id = await holt.add();
    holt.app.latex.answer = () => refused("unavailable", null);
    await drafted(holt, id);
    const [version] = (await holt.ended(id)).versions;
    holt.app.latex.answer = (_, nth) => compiled(nth);
    const response = await holt.edit(id, "compile", { source: version!.resume });
    expect(response.json()).toMatchObject({
      ok: true,
      version: 1,
      application: {
        latest_version: 1,
        versions: [{ pdfs: { resume: { pages: 1, error: null }, cover_letter: { pages: null } } }],
      },
    });
    expect(holt.app.audit().at(-1)?.action).toBe("applier.version.pdf");
  });

  it("compiles one document at a time for a role, and refuses too much text", async () => {
    const { first, edit, id, app, get } = await prepared();
    let finish: (() => void) | undefined;
    app.latex.answer = (_, nth) =>
      new Promise((resolve) => (finish = () => resolve(compiled(nth))));
    const source = `${first.resume}% one\n`;
    const slow = edit(id, "compile", { source });
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect((await edit(id, "compile", { source: `${source}% two\n` })).json()).toMatchObject({
      ok: false,
      error: { code: "busy" },
    });
    finish?.();
    expect((await slow).json()).toMatchObject({ ok: true, version: 2 });

    const long = `${first.resume}${"é".repeat(64 * 1024)}`;
    for (const to of ["versions", "compile"] as const) {
      expect((await edit(id, to, { source: long })).json()).toEqual({
        error: "draft_too_large",
      });
      expect((await edit(id, to, { source: "x".repeat(300_000) })).statusCode).toBe(413);
      expect((await edit(id, to, { source: " " })).json()).toEqual({ error: "invalid_draft" });
      expect((await edit(id, to, { version: 9, source: "x" })).statusCode).toBe(404);
    }
    expect((await get(id)).latest_version).toBe(2);
  });
});

describe("templates in My profile", () => {
  const context = async ({ inject }: Fixture) =>
    applierContextSchema.parse((await inject("GET", "/context")).json()).templates;

  it("start as Holt's own, and are replaced, viewed, downloaded and removed", async () => {
    const holt = await fixture();
    const { app, inject } = holt;
    expect(await context(holt)).toEqual({
      resume: { name: null, source: RESUME, pages: null, error: null },
      cover_letter: { name: null, source: LETTER, pages: null, error: null },
    });
    // Holt's own PDF is made when it is asked for, once.
    for (const time of [1, 2]) {
      expect((await inject("GET", "/templates/resume/pdf")).body, `${time}`).toBe(
        "%PDF-1.5 made-up 1",
      );
    }
    const saved = await inject("PUT", "/templates/resume", { name: "My CV.tex", source: OWN });
    expect(applierContextSchema.parse(saved.json()).templates.resume).toEqual({
      name: "My CV.tex",
      source: OWN,
      pages: 1,
      error: null,
    });
    const pdf = await inject("GET", "/templates/resume/pdf");
    expect(pdf.body).toBe("%PDF-1.5 made-up 2");
    expect(pdf.headers).toMatchObject({
      "content-disposition": 'attachment; filename="resume-template.pdf"',
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    expect((await inject("GET", "/templates/resume/tex")).body).toBe(OWN);
    expect((await inject("GET", "/templates/other/tex")).statusCode).toBe(404);

    expect((await inject("DELETE", "/templates/resume", {})).statusCode).toBe(200);
    expect((await inject("DELETE", "/templates/resume", {})).statusCode).toBe(404);
    expect((await context(holt)).resume.name).toBeNull();

    const rows = app.audit().filter(({ action }) => action.startsWith("applier.template"));
    expect(rows.map(({ action, target, detail }) => [action, target, detail])).toEqual([
      ["applier.template.save", "resume", JSON.stringify({ bytes: Buffer.byteLength(OWN) })],
      ["applier.template.remove", "resume", "{}"],
    ]);
    expect(app.logs() + JSON.stringify(app.audit())).not.toMatch(/Quarry|My CV/);
  });

  it("refuse a file without the structure, and keep one that does not compile with its error", async () => {
    const holt = await fixture();
    const save = (body: Record<string, unknown>) => holt.inject("PUT", "/templates/resume", body);
    const lacking = await save({ name: "a.tex", source: "Hello" });
    expect(lacking.statusCode).toBe(400);
    expect(lacking.json()).toMatchObject({
      error: "invalid_template",
      problems: [expect.stringContaining("\\begin{document}")],
    });
    for (const name of ["a.pdf", "../a.tex", ".tex"]) {
      expect((await save({ name, source: OWN })).statusCode, name).toBe(400);
    }
    const large = OWN.replace("%", `%${"é".repeat(32 * 1024)}`);
    expect((await save({ name: "a.tex", source: large })).statusCode).toBe(413);
    expect((await context(holt)).resume.name).toBeNull();

    holt.app.latex.answer = () => refused("tex", 12);
    expect((await save({ name: "a.tex", source: OWN })).statusCode).toBe(200);
    expect((await context(holt)).resume).toMatchObject({
      name: "a.tex",
      pages: null,
      error: { line: 12 },
    });
    expect((await holt.inject("GET", "/templates/resume/pdf")).statusCode).toBe(404);
    const id = await holt.add();
    const refusedRun = await holt.prepare(id);
    expect(refusedRun.statusCode).toBe(409);
    expect(refusedRun.json()).toEqual({ error: "template_broken" });
    expect((await holt.get(id)).latest_run).toBeNull();
    await holt.inject("DELETE", "/templates/resume", {});
    expect((await holt.prepare(id)).statusCode).toBe(202);
  });

  it("keep the last PDF when a new source does not compile", async () => {
    const holt = await fixture();
    const save = (source: string) =>
      holt.inject("PUT", "/templates/resume", { name: "mine.tex", source });
    await save(OWN);
    holt.app.latex.answer = () => refused("tex", 12);
    await save(`${OWN}% changed\n`);
    expect((await context(holt)).resume).toMatchObject({
      source: `${OWN}% changed\n`,
      pages: 1,
      error: { line: 12 },
    });
    expect((await holt.inject("GET", "/templates/resume/pdf")).body).toBe("%PDF-1.5 made-up 1");
  });

  it("refuses to remove a template while a save is compiling it", async () => {
    const holt = await fixture();
    let finish: (() => void) | undefined;
    holt.app.latex.answer = (_, nth) =>
      new Promise((resolve) => {
        finish = () => resolve(compiled(nth));
      });
    const saving = holt.inject("PUT", "/templates/resume", { name: "mine.tex", source: OWN });
    await vi.waitFor(() => expect(finish).toBeDefined());
    const removing = await holt.inject("DELETE", "/templates/resume", {});
    expect(removing.statusCode).toBe(409);
    expect(removing.json()).toEqual({ error: "busy" });
    finish?.();
    expect((await saving).statusCode).toBe(200);
    expect((await holt.inject("DELETE", "/templates/resume", {})).statusCode).toBe(200);
  });

  it("give the draft its layout, and their words count as the owner's", async () => {
    const holt = await fixture();
    await holt.inject("PUT", "/templates/resume", { name: "mine.tex", source: OWN });
    const id = await holt.add();
    const resume = splitDocument(OWN)!.content;
    await drafted(holt, id, { ...DRAFT, resume });
    const [version] = (await holt.ended(id)).versions;
    expect(layoutOf(version!.resume)).toBe(layoutOf(OWN));
    // About me holds neither the school nor the tools: the template does.
    expect(version?.flags).toEqual([]);
    await holt.inject("DELETE", "/templates/resume", {});
    const names = (await holt.get(id)).versions[0]?.flags.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["Polytechnic", "OpenCV"]));
  });
});

describe("the words of a LaTeX document", () => {
  it("leave out commands, links, column specs and lengths, for every template", () => {
    for (const [source, line] of [
      [OWN, "Larkspur Polytechnic"],
      [RESUME, "- Rebuilt the queue that schedules 40 weather balloons"],
      [LETTER, "Saltmarsh Signals"],
    ] as const) {
      const words = latexText(source);
      expect(words).toContain(line);
      expect(words).not.toMatch(/[\\{}]|https?:|mailto|\d(?:pt|in|em)\b|textwidth|leftmargin/);
    }
    expect(latexText(OWN)).toContain("9% to 2%");
  });

  it("raise no flag about the template itself", () => {
    const flags = (source: string, known: string[]) => {
      const version = { resume: source, cover_letter: "ok", format: "latex" as const };
      return flagClaims(version, vocabulary(known), vocabulary([])).map(({ name }) => name);
    };
    expect(flags(OWN, [templateText(OWN)])).toEqual([]);
    for (const source of [RESUME, LETTER])
      expect(flags(source, [templateText(source)])).toEqual([]);
    const content = "\\cvEntry{Botany Technician}{2025}{Glass Orchard}{Larkspur}";
    // Every flag is a word a reader sees.
    expect(flags(built(RESUME, content), [ABOUT.text, ...Object.values(FACTS), POSTING])).toEqual([
      "2025",
      "Larkspur",
    ]);
  });

  it("are what a question about the role is answered from", async () => {
    const holt = await prepared();
    await holt.inject("POST", `/applications/${holt.id}/messages`, {
      choice: { provider: "orchard", model: "haiku", effort: null },
      text: "Is it short?",
    });
    const text = fileOf(holt, await holt.call(3), "prepared.md");
    expect(text).toContain("- Built a seed sorter in Python.");
    expect(text).not.toMatch(/\\item|documentclass/);
  });
});

it("keeps every run when the migration rebuilds their table", () => {
  const migrations = join(makeTempDir(), "migrations");
  mkdirSync(migrations);
  for (const migration of loadMigrations().filter(({ version }) => version < 28)) {
    writeFileSync(join(migrations, migration.name), migration.sql);
  }
  const db = openDatabase(makeTempDir());
  migrate(db, migrations);
  db.exec(`
    INSERT INTO applier_applications (id, company, role, date, status, posting)
      VALUES ('a', 'c', 'r', '2026-12-01', 'ready', 'p');
    INSERT INTO applier_runs (id, application_id, kind, provider, model, effort, anyway, state, step,
      reason, previous_status, check_result, created_at, started_at, ended_at)
      VALUES ('one', 'a', 'prepare', 'claude', 'sonnet', 'high', 1, 'failed', 'draft', 'parse',
        'queued', '{}', '2026-12-01', '2026-12-02', '2026-12-03'),
      ('two', 'a', 'question', 'claude', 'haiku', NULL, 0, 'running', NULL, NULL, NULL, NULL,
        '2026-12-04', NULL, NULL);
    INSERT INTO applier_versions (application_id, version, created_at, source, run_id, resume,
      cover_letter, choices, source_documents, format)
      VALUES ('a', 1, '2026-12-03', 'agent', 'one', '# One', 'Dear', '[]', '[]', 'markdown');`);
  const rows = () => db.prepare("SELECT rowid, * FROM applier_runs ORDER BY rowid").all();
  const before = rows();
  expect(migrate(db).applied).toEqual([
    "0028_applier_latex.sql",
    "0029_chat_work.sql",
    "0030_unattended_work.sql",
    "0031_scout_pulls.sql",
    "0032_applier_selection.sql",
    "0033_gemini_provider.sql",
    "0034_applier_removed.sql",
    "0035_perf_indexes.sql",
    "0036_helpers.sql",
    "0037_chat_messages_read.sql",
    "0038_quota.sql",
    "0039_arena_measurement.sql",
    "0040_chat_review.sql",
    "0041_context_notes.sql",
  ]);
  expect(rows()).toEqual(before);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  // One active run of a kind for each role, as before.
  expect(() =>
    db.exec(
      "INSERT INTO applier_runs (id, application_id, kind, provider, state, created_at) " +
        "VALUES ('three', 'a', 'question', 'claude', 'queued', '2026-12-05')",
    ),
  ).toThrow(/UNIQUE/);
  db.close();
});
