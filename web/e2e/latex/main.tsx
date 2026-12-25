/**
 * A page for the browser tests of the LaTeX components (web/e2e/latex.spec.ts). It is built and
 * served by e2e/server.mjs only, under Holt's real security headers, and is no part of the app.
 * Both PDFs were made from the built-in template by the real compiler.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BUILT_IN_TEMPLATES } from "../../../server/src/applier/latex/samples.js";
import {
  LatexDocument,
  type CompiledPdf,
  type LatexOutcome,
} from "../../src/applier/latex/LatexDocument.js";
import { initTheme } from "../../src/theme.js";
import "../../src/styles/tokens.css";
import "../../src/styles/app.css";

initTheme();

async function sample(name: string, pages: number): Promise<CompiledPdf> {
  const response = await fetch(`/latex-harness/${name}.pdf`);
  return { pdf: new Uint8Array(await response.arrayBuffer()), pages, fileName: "resume.pdf" };
}

/** Stands in for the server: \sektion is an error, "Second page" makes a long document. */
async function compile(source: string): Promise<LatexOutcome> {
  await new Promise((resolve) => setTimeout(resolve, 150));
  const lines = source.split("\n");
  const line = lines.findIndex((text) => text.includes("\\sektion")) + 1;
  if (line > 0) {
    const message = "Undefined control sequence.";
    return { ok: false, error: { code: "tex", message, line } };
  }
  const isLong = source.includes("Second page");
  return { ok: true, ...(await sample(isLong ? "two-pages" : "resume", isLong ? 2 : 1)) };
}

const state = new URLSearchParams(location.search).get("state");
const compiled =
  state === "new"
    ? null
    : state === "broken"
      ? { pdf: new Uint8Array(9), pages: 1, fileName: "resume.pdf" }
      : undefined;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main className="main-content">
      <LatexDocument
        title="Resume"
        source={BUILT_IN_TEMPLATES.resume}
        compiled={compiled === undefined ? await sample("resume", 1) : compiled}
        compile={compile}
      />
    </main>
  </StrictMode>,
);
