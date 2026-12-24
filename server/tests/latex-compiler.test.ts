import { chmodSync, readFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { LATEX_SOURCE_BYTES } from "@holt/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createLatexCompiler } from "../src/applier/latex/compiler.js";
import { BUILT_IN_TEMPLATES } from "../src/applier/latex/samples.js";
import { applyModelOutput, escapeLatex } from "../src/applier/latex/template.js";
import { makeTempDir } from "./helpers.js";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A stand-in for the compiler: `answer` gets each request's header and source. */
async function fakeCompiler(
  answer: (socket: Socket, header: Record<string, unknown>, source: string) => void,
): Promise<string> {
  const path = join(makeTempDir(), "sock");
  const server = createServer((socket) => {
    let data = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      const end = data.indexOf(0x0a);
      if (end < 0) return;
      const header = JSON.parse(data.toString("utf8", 0, end)) as Record<string, unknown>;
      if (data.length - end - 1 < Number(header["bytes"])) return;
      socket.removeAllListeners("data");
      answer(socket, header, data.toString("utf8", end + 1));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

const success = (pdf: string, synctex = "", pages = 1): string =>
  `${JSON.stringify({ ok: true, pages, passes: 1, pdf_bytes: pdf.length, synctex_bytes: synctex.length })}\n${pdf}${synctex}`;

describe("the compiler client", () => {
  it("sends the source and returns the PDF, its pages and the SyncTeX file", async () => {
    const requests: unknown[] = [];
    const socketPath = await fakeCompiler((socket, header, source) => {
      requests.push([header, source]);
      const bytes = success("%PDF-1.7 body", header["synctex"] === true ? "trace" : "", 2);
      // In small pieces, as a real connection may deliver them.
      for (const byte of bytes) socket.write(byte);
      socket.end();
    });
    const compiler = createLatexCompiler({ socketPath });
    expect(await compiler.compile("caf\u00e9", { synctex: true })).toEqual({
      ok: true,
      pages: 2,
      pdf: Buffer.from("%PDF-1.7 body"),
      synctex: Buffer.from("trace"),
    });
    expect(await compiler.compile("x")).toMatchObject({ ok: true, synctex: null });
    expect(requests).toEqual([
      [{ v: 1, bytes: 5, synctex: true }, "caf\u00e9"],
      [{ v: 1, bytes: 1, synctex: false }, "x"],
    ]);
  });

  it("passes on an error with its line", async () => {
    const error = { code: "tex", message: "Undefined control sequence.", line: 12 };
    const socketPath = await fakeCompiler((socket) => {
      socket.write(`${JSON.stringify({ ok: false, ...error })}\n`);
    });
    expect(await createLatexCompiler({ socketPath }).compile("x")).toEqual({ ok: false, error });
  });

  it("compiles nothing without the sandbox", async () => {
    const missing = createLatexCompiler({ socketPath: join(makeTempDir(), "none") });
    expect(await missing.compile("x")).toMatchObject({
      ok: false,
      error: { code: "unavailable", line: null },
    });
    const closed = await fakeCompiler(() => undefined);
    chmodSync(closed, 0);
    expect(await createLatexCompiler({ socketPath: closed }).compile("x")).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    const socketPath = await fakeCompiler((socket) => {
      const answer = { ok: false, code: "sandbox", message: "Not complete.", line: null };
      socket.write(`${JSON.stringify(answer)}\n`);
    });
    expect(await createLatexCompiler({ socketPath }).compile("x")).toEqual({
      ok: false,
      error: { code: "unavailable", message: "Not complete.", line: null },
    });
  });

  it("does not trust a broken answer", async () => {
    for (const answer of [
      "",
      "not json\n",
      "x".repeat(10_000),
      '{"ok":true}\n',
      success("not a PDF"),
      `${success("%PDF-1.7")}more`,
      success("%PDF-1.7").slice(0, -2),
      '{"ok":true,"pages":1,"passes":1,"pdf_bytes":999999999,"synctex_bytes":0}\n',
      '{"ok":false,"code":"other","message":"x","line":null}\n',
    ]) {
      const socketPath = await fakeCompiler((socket) => socket.end(answer));
      expect(await createLatexCompiler({ socketPath }).compile("x"), answer).toMatchObject({
        ok: false,
        error: { code: "unavailable" },
      });
    }
  });

  it("stops waiting, and closes the connection, after its own limit or an abort", async () => {
    let closed = 0;
    const socketPath = await fakeCompiler((socket) => {
      socket.resume();
      socket.on("close", () => (closed += 1));
    });
    const slow = createLatexCompiler({ socketPath, timeoutMs: 50 });
    expect(await slow.compile("x")).toMatchObject({ ok: false, error: { code: "timeout" } });
    const controller = new AbortController();
    const pending = createLatexCompiler({ socketPath }).compile("x", { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("the owner left")), 50);
    await expect(pending).rejects.toThrow("the owner left");
    await expect.poll(() => closed).toBe(2);
  });

  it("compiles one at a time, refuses a long queue and too much source", async () => {
    let active = 0;
    let most = 0;
    const socketPath = await fakeCompiler((socket) => {
      active += 1;
      most = Math.max(most, active);
      setTimeout(() => {
        active -= 1;
        socket.end(success("%PDF-1.7"));
      }, 5);
    });
    const compiler = createLatexCompiler({ socketPath });
    const results = await Promise.all(Array.from({ length: 10 }, () => compiler.compile("x")));
    expect(most).toBe(1);
    expect(results.filter(({ ok }) => ok)).toHaveLength(8);
    expect(results.at(-1)).toMatchObject({ ok: false, error: { code: "busy" } });
    expect(await compiler.compile("x")).toMatchObject({ ok: true });
    expect(await compiler.compile("é".repeat(LATEX_SOURCE_BYTES / 2 + 1))).toMatchObject({
      ok: false,
      error: { code: "limit" },
    });
  });
});

/** The real compiler: CI's "LaTeX compiler" job sets this (deploy/tests/test_latex.py). */
const live = process.env["HOLT_LATEX_SOCKET"];

describe.skipIf(live === undefined)("the real compiler", () => {
  const compiler = createLatexCompiler({ socketPath: live ?? "" });

  it("compiles the built-in templates and one of the owner's kind to one page each", async () => {
    const own = readFileSync(new URL("fixtures/own-resume.tex", import.meta.url), "utf8");
    for (const source of [BUILT_IN_TEMPLATES.resume, BUILT_IN_TEMPLATES.cover_letter, own]) {
      const result = await compiler.compile(source, { synctex: true });
      expect(result).toMatchObject({ ok: true, pages: 1 });
      expect(result.ok && result.synctex?.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    }
  }, 60_000);

  it("prints escaped text, and content built on a template", async () => {
    let text = 'He said "R&D" -- 50% <x> |y| [z] `q` {a} \\b • … – — ‘ ’ “ ” € ™ ° → ← ≈ ≠ ≤ ≥ −';
    for (let code = 0x20; code < 0x7f; code += 1) text += ` ${String.fromCharCode(code)}`;
    text += " àéîõüçñ ÀÉÎÕÜÇÑ ß ø å æ œ ł š ž";
    const built = applyModelOutput(
      BUILT_IN_TEMPLATES.resume,
      `\\section{Test}\n\\begin{itemize}\n\\item ${escapeLatex(text)}\n\\end{itemize}`,
    );
    expect(built).toMatchObject({ ok: true });
    expect(built.ok && (await compiler.compile(built.source))).toMatchObject({
      ok: true,
      pages: 1,
    });
  }, 60_000);

  it("names the line of an error", async () => {
    const source = BUILT_IN_TEMPLATES.resume.replace("\\section{Skills}", "\\sektion{Skills}");
    const line = source.split("\n").findIndex((text) => text.startsWith("\\sektion")) + 1;
    expect(await compiler.compile(source)).toEqual({
      ok: false,
      error: { code: "tex", message: "Undefined control sequence.", line },
    });
  }, 60_000);
});
