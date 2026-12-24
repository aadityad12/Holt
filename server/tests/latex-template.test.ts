import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { BUILT_IN_TEMPLATES } from "../src/applier/latex/samples.js";
import {
  applyModelOutput,
  checkTemplate,
  escapeLatex,
  splitDocument,
  templateCommands,
  type TemplateResult,
} from "../src/applier/latex/template.js";

const tex = String.raw;

/** A small layout of the owner's, with text before \documentclass and commands of many kinds. */
const LAYOUT = tex`% \begin{document} in a comment is not the start
\RequirePackage{fix-cm}
\documentclass[11pt]{article}
\usepackage{hyperref} % packages
\newcommand{\bodysize}{\fontsize{10}{12}\selectfont}
\newcommand{\linkKiln}{https://code.example.com/kiln}
\newcommand*\projHead[5]{\textbf{#1} #2 #3 \href{#4}{#5}}
\renewcommand{\labelitemi}{--}
\newcommand{\note}[2][plain]{\textit{#1} #2}
\def\pair#1#2{#1: #2}
\NewDocumentCommand{\award}{O{2026} m m}{#1 #2 #3}
\newcommand{\listStart}{\begin{itemize}\small}
\newcommand{\listEnd}{\end{itemize}\vspace{-4pt}}
\newenvironment{entries}{\begin{list}{}{}}{\end{list}}
\begin{document}`;
const CONTENT = tex`
\begin{center}
  {\Huge Wren Example} \\ \vspace{1pt}
  \href{tel:5550100}{555-0100}
\end{center}
\bodysize
\section{Work}
\listStart
  \item Fired 300 pots
\listEnd
\begin{entries}\item[] Sample\end{entries}
\projHead{Kiln}{C}{2026}{\linkKiln}{Code}
\begin{tabular*}{0.9\textwidth}{l@{\extracolsep{\fill}}r} a & b \\[2pt] \end{tabular*}
\vskip 4pt
`;
const BASE = `${LAYOUT}${CONTENT}\\end{document}\n% kept\n`;

const problemsOf = (result: TemplateResult): string[] =>
  result.ok ? [] : result.problems.map(({ message }) => message);
const contentProblems = (content: string): string[] => problemsOf(applyModelOutput(BASE, content));

describe("the parts of a document", () => {
  it("splits at the real start and end, and keeps every byte", () => {
    const parts = splitDocument(BASE);
    expect(parts).toEqual({
      layout: LAYOUT,
      content: CONTENT,
      ending: "\\end{document}\n% kept\n",
    });
    expect(splitDocument("\\begin{document} never ended")).toBeUndefined();
    expect(splitDocument("% \\begin{document}\n\\end{document}")).toBeUndefined();
    const extra = tex`\newcommand{\example}{\begin{document}\end{document}}`;
    expect(splitDocument(`${extra}\n${BASE}`)?.content).toBe(CONTENT);
    expect(splitDocument(tex`\\begin{document} This is text \end{document}`)).toBeUndefined();
  });

  it("says what a template lacks", () => {
    expect(checkTemplate(BASE)).toEqual([]);
    expect(checkTemplate("Hello")[0]?.message).toContain("\\begin{document}");
    expect(checkTemplate("\\begin{document}\\end{document}")[0]?.message).toContain(
      "\\documentclass",
    );
  });

  it("reads the owner's commands, whatever they are called", () => {
    const commands = new Map(templateCommands(LAYOUT).map((entry) => [entry.name, entry]));
    const shape = (name: string) => {
      const entry = commands.get(name);
      return entry && [entry.parts, entry.optional, entry.links, entry.layoutOnly];
    };
    expect(shape("projHead")).toEqual([5, false, [3], false]);
    expect(shape("note")).toEqual([1, true, [], false]);
    expect(shape("pair")).toEqual([2, false, [], false]);
    expect(shape("award")).toEqual([2, true, [], false]);
    expect(shape("linkKiln")).toEqual([0, false, [], false]);
    expect(shape("bodysize")).toEqual([0, false, [], true]);
    // It ends a list, so it is needed as often as the content needs lists.
    expect(shape("listEnd")).toEqual([0, false, [], false]);
  });
});

describe("a model's content", () => {
  it("keeps the owner's layout byte for byte", () => {
    const result = applyModelOutput(BASE, "\n\n\\section{Work}\nNew text\n\n");
    expect(result).toEqual({
      ok: true,
      source: `${LAYOUT}\n\\section{Work}\nNew text\n\\end{document}\n% kept\n`,
    });
  });

  it("accepts the owner's own content, and the built-in templates", () => {
    const { resume, cover_letter } = BUILT_IN_TEMPLATES;
    const own = readFileSync(new URL("fixtures/own-resume.tex", import.meta.url), "utf8");
    for (const source of [BASE, own, resume, cover_letter]) {
      expect(applyModelOutput(source, source)).toMatchObject({ ok: true });
      const content = splitDocument(source)?.content ?? "";
      expect(applyModelOutput(source, content)).toMatchObject({ ok: true });
    }
  });

  it("accepts new and reordered content made of the owner's commands and plain text", () => {
    const content = tex`
\projHead{Glaze}{Rust}{2025}{https://code.example.com/glaze\_db?a=1\&b=2}{Code}
\note{Uses \textbf{bold}, 35\% \& \$5, caf\'e, $n \approx 3$ and A\_B}
\note[odd]{x} \pair{a}{b} \award[2025]{c}{d}
\listStart
  \item One
  % a comment on its own line
  \item Two
\listEnd
\listStart \item Three \listEnd
\begin{itemize} \item Four \end{itemize}
\begin{entries}\item[] Five\end{entries}
\href{mailto:wren@example.com}{Write} \url{\linkKiln/issues}`;
    expect(applyModelOutput(BASE, content)).toMatchObject({ ok: true });
  });

  it("takes a whole document when its layout is unchanged", () => {
    const whole = `${LAYOUT.replaceAll("\n", "\r\n")}  \nNew text\n\\end{document}\n% kept\n`;
    const result = applyModelOutput(BASE, whole);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.source.startsWith(`${LAYOUT}\n`)).toBe(true);
  });

  it("refuses a changed preamble and names the line", () => {
    for (const [change, line] of [
      [BASE.replace("[11pt]", "[9pt]"), 3],
      [BASE.replace("% packages", "\n\\usepackage{times}"), 4],
      [BASE.replace("\\RequirePackage{fix-cm}\n", ""), 2],
      [BASE.replace("{10}{12}", "{8}{9}"), 5],
    ] as const) {
      const result = applyModelOutput(BASE, change);
      expect(result).toMatchObject({ ok: false, problems: [{ line }] });
      expect(problemsOf(result)[0]).toContain("was changed");
    }
  });

  it("refuses layout and fonts the owner's content does not use", () => {
    for (const content of [
      tex`\vspace{-20pt} x`,
      tex`\vspace*{1pt} x`,
      tex`\tiny x`,
      tex`\fontsize{8}{9}\selectfont x`,
      tex`\newpage x`,
      tex`\textcolor{white}{hidden}`,
      tex`\setlength{\parskip}{0pt} x`,
      tex`\parindent=0pt x`,
      tex`\vskip -40pt x`,
      tex`\begin{multicols}{2}x\end{multicols}`,
      tex`\begin{itemize}[leftmargin=0pt]\item x\end{itemize}`,
      tex`\begin{enumerate}\item x\end{enumerate}`,
      tex`\begin{tabular*}{2\textwidth}{l@{\extracolsep{\fill}}r} a & b \end{tabular*}`,
      tex`one \\[-30pt] two`,
      tex`one \\ [-30pt] two`,
      tex`\unknowncommand x`,
    ]) {
      expect(contentProblems(content)[0], content).toMatch(/is not part of your layout/);
    }
  });

  it("accepts the template's formatting but refuses extra size switches", () => {
    expect(
      applyModelOutput(
        BASE,
        tex`\begin{center}{\Huge Wren} \vspace{1pt}\end{center} \vskip 4pt \bodysize x`,
      ),
    ).toMatchObject({ ok: true });
    const result = applyModelOutput(BASE, "\\bodysize a\n\\bodysize b\n\\bodysize c");
    const line = LAYOUT.split("\n").length + 2;
    expect(result).toMatchObject({
      ok: false,
      problems: [
        { line, message: expect.stringContaining("\\bodysize") },
        { line: line + 1, message: expect.stringContaining("\\bodysize") },
      ],
    });
  });

  it("refuses what reads, writes, runs or redefines", () => {
    for (const content of [
      tex`\input{/etc/passwd}`,
      tex`\input|"id"`,
      tex`\include{x}`,
      tex`\openin5=x`,
      tex`\immediate\write18{id}`,
      tex`\openout5=x`,
      tex`\directlua{os.execute("id")}`,
      tex`\special{x}`,
      tex`\pdfliteral{x}`,
      tex`\pdfobj file {x}`,
      tex`\def\textbf{x}`,
      tex`\let\x\input`,
      tex`\newcommand{\x}{y}`,
      tex`\renewcommand{\bodysize}{\tiny}`,
      tex`\catcode37=12`,
      tex`\csname input\endcsname{x}`,
      tex`\expandafter\x`,
      tex`\usepackage{shellesc}`,
      tex`\loop\iftrue\repeat`,
      tex`\begin{verbatim}x\end{verbatim}`,
      tex`\begin{filecontents}{x}y\end{filecontents}`,
      tex`\everypar{x}`,
      tex`\AtEndDocument{x}`,
      tex`\end{document}\input{x}`,
      tex`\begin{document}`,
    ]) {
      expect(contentProblems(content), content).toContainEqual(
        expect.stringMatching(/is not allowed|has no matching/),
      );
    }
  });

  it("sees through other spellings of a command", () => {
    expect(contentProblems("^^5cinput{x}")).toContain("^^ is not allowed.");
    expect(contentProblems("$\\^^5cinput{x}$")).toContain("^^ is not allowed.");
    expect(contentProblems("%\n\\input{x}")).toContain("\\input is not allowed in content.");
    expect(contentProblems("\\\\\\input{x}")).toContain("\\input is not allowed in content.");
  });

  it("refuses body commands that can change what later text means even on a copied line", () => {
    const base = BASE.replace("\\vskip 4pt", "\\ifx\\a\\b x\\fi % odd");
    const line = "\\ifx\\a\\b x\\fi % odd";
    expect(contentProblems(line)).not.toEqual([]);
    expect(problemsOf(applyModelOutput(base, `  ${line}`))).toContain(
      "\\ifx is not allowed in content.",
    );
    expect(problemsOf(applyModelOutput(base, `${line} more`))).toContain(
      "\\fi is not allowed in content.",
    );
  });

  it("refuses changed spacing in custom command arguments and list options", () => {
    const base = BASE.replace(
      "\\begin{document}",
      tex`\newcommand{\gap}[1]{\vspace{#1}}
\newcommand{\spaceThen}[2]{\gap{#1} #2}
\begin{document}`,
    ).replace("\\section{Work}", tex`\section{Work} \spaceThen{1pt}{Work}`);
    expect(applyModelOutput(base, tex`\spaceThen{1pt}{New text}`).ok).toBe(true);
    for (const content of [
      tex`\spaceThen{10pt}{New text}`,
      tex`\begin{entries}[label=*]\item Text\end{entries}`,
      tex`\begin{entries}\item[New label] Text\end{entries}`,
      tex`$$x$$`,
      tex`\Huge Text`,
      tex`\vskip 4pt plus 9pt Text`,
    ]) {
      expect(applyModelOutput(base, content).ok, content).toBe(false);
    }
    expect(applyModelOutput(BASE, BASE.replace("% kept", "% changed")).ok).toBe(false);
    const box = BASE.replace("\\section{Work}", tex`\hbox to 10pt {Fixed text}`);
    expect(applyModelOutput(box, tex`\hbox to 5pt {Fixed text}`).ok).toBe(false);
    expect(applyModelOutput(box, tex`\hbox to 10pt {Fixed text}`).ok).toBe(true);
  });

  it("reads past a comment to find the option or length that LaTeX would take", () => {
    for (const content of [
      "one \\\\%\n[-30pt] two",
      "one \\\\ %\n*[-30pt] two",
      "\\begin{itemize}\\item%\n[Big] x\\end{itemize}",
      "\\vskip%\n40pt x",
    ]) {
      expect(applyModelOutput(BASE, content).ok, content).toBe(false);
    }
    // A length that the owner only uses inside another command cannot be set on its own.
    const ruled = BASE.replace("\\vskip 4pt", "\\rule{\\linewidth}{1pt}");
    expect(applyModelOutput(ruled, "\\linewidth%\n=9in x").ok).toBe(false);
    const raised = BASE.replace("\\vskip 4pt", "\\raisebox{1pt}[2pt]{x}");
    expect(applyModelOutput(raised, "\\raisebox{1pt}[2pt]{y}").ok).toBe(true);
    expect(applyModelOutput(raised, "\\raisebox{1pt}[2pt][9in]{y}").ok).toBe(false);
  });

  it("refuses links that are not plain web or mail addresses", () => {
    for (const address of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "run:/bin/sh",
      "tel:5550199",
      "\\input{x}",
      "https://a.example/ b",
      "",
    ]) {
      for (const content of [
        `\\href{${address}}{x}`,
        `\\url{${address}}`,
        `\\projHead{a}{b}{c}{${address}}{x}`,
      ]) {
        expect(contentProblems(content), content).toContain(
          "A link must be a plain http, https or mailto address.",
        );
      }
    }
    expect(contentProblems("\\href{https://a.example/%20}{x}")[0]).toContain("with \\% for a %");
    // The owner's own address may stay.
    expect(contentProblems("\\href{tel:5550100}{555-0100}")).toEqual([]);
  });

  it("explains the usual mistakes, with the line in the built document", () => {
    const first = LAYOUT.split("\n").length + 1;
    const result = applyModelOutput(BASE, "Fine\nCut costs by 30% in R&D for C# and a_b\n");
    expect(result).toEqual({
      ok: false,
      refused: expect.stringContaining("Fine\nCut costs"),
      problems: [
        {
          line: first + 1,
          message: "Write \\% for a percent sign. A plain % hides the rest of the line.",
        },
      ],
    });
    expect(contentProblems("R&D, C#, a_b, x^2")).toHaveLength(4);
    expect(contentProblems("\\projHead{a}{b}{c}")).toEqual([
      "\\projHead needs 5 {…} parts and has 3.",
    ]);
    expect(contentProblems("\\note\n\n{x}")).toEqual(["\\note needs 1 {…} part and has 0."]);
    expect(contentProblems("\\textbf{open")).toEqual(["This { is never closed."]);
    expect(contentProblems("closed}")).toEqual(["This } closes nothing."]);
    expect(contentProblems("\\begin{itemize}\\item x")).toEqual([
      "\\begin{itemize} is never ended.",
    ]);
    expect(contentProblems("$5 a day")).toEqual(["This $ is never closed."]);
    expect(contentProblems("a\u0007b")).toEqual(["There is an invisible control character here."]);
    expect(contentProblems(" \n ")).toEqual(["There is no content."]);
  });

  it("answers quickly for hostile sizes", () => {
    const started = performance.now();
    for (const content of [
      "{".repeat(200_000),
      "\\projHead{".repeat(20_000),
      "&".repeat(200_000),
      "\\begin{itemize}".repeat(20_000),
      "^".repeat(200_000),
      "\\textbf{a} ".repeat(20_000) + "}",
    ]) {
      const problems = contentProblems(content);
      expect(problems.length).toBeGreaterThan(0);
      expect(problems.length).toBeLessThanOrEqual(20);
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("escapeLatex", () => {
  it("escapes every character with a meaning in LaTeX", () => {
    expect(escapeLatex("R&D 50% $5 #1 a_b {x} ~ ^ \\ < > |")).toBe(
      tex`R\&D 50\% \$5 \#1 a\_b \{x\} \textasciitilde{} \textasciicircum{} \textbackslash{} \textless{} \textgreater{} \textbar{}`,
    );
    expect(escapeLatex("\\input{/etc/passwd}")).toBe(tex`\textbackslash{}input\{/etc/passwd\}`);
    expect(escapeLatex("[x] -- `a`")).toBe(tex`{[}x{]} -{}- \textasciigrave{}a\textasciigrave{}`);
  });

  it("makes real quotes, single spaces and visible characters only", () => {
    expect(escapeLatex('She said "yes" ("no")')).toBe("She said ``yes'' (``no'')");
    expect(escapeLatex("a\n\n b\t\u200bc\u0007 5\u00a0km")).toBe("a b c 5~km");
    expect(escapeLatex("caf\u0065\u0301 → ≥ é")).toBe("café $\\rightarrow$ $\\geq$ é");
  });

  it("makes text that the content check accepts", () => {
    let every = "";
    for (let code = 0; code < 0x250; code += 1) every += String.fromCharCode(code);
    for (const text of [every, "\\\\[3pt] %x\n^^5cinput{x} $$ \\end{document}"]) {
      expect(contentProblems(`\\note{${escapeLatex(text)}}`)).toEqual([]);
    }
  });
});
