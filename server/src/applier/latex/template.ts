/**
 * The owner's layout and a model's content, kept apart.
 *
 * A LaTeX document is two parts: everything up to and including `\begin{document}` (packages,
 * fonts, margins and the owner's own commands) and the content after it. The owner may edit
 * both. A model fills in content only: Holt builds the document from the owner's first part,
 * byte for byte, and checks the content against what that part and the owner's present
 * content already use. This is a list of what is allowed, so an unknown command is refused.
 *
 * It keeps the layout the owner's. It is not what makes compiling safe: that is the sandbox
 * (docs/threat-model.md, "Compiling LaTeX").
 */

export interface TemplateProblem {
  /** The line in the built document, from 1. Null when it is about the document as a whole. */
  line: number | null;
  message: string;
}

export type TemplateResult =
  | {
      ok: true;
      /** The whole document, ready to compile. */
      source: string;
      /** Allowed, but worth showing the owner: the model leans on the layout more than before. */
      warnings: TemplateProblem[];
    }
  | { ok: false; problems: TemplateProblem[] };

export interface DocumentParts {
  /** Up to and including `\begin{document}`. */
  layout: string;
  content: string;
  /** From `\end{document}` on. */
  ending: string;
}

/** A command the owner's layout defines. */
export interface TemplateCommand {
  /** Without the backslash. */
  name: string;
  /** How many `{…}` parts it needs. */
  parts: number;
  /** Whether a `[…]` part may come first. */
  optional: boolean;
  /** Which of its parts are used as a link address, from 0. */
  links: number[];
  /** Whether it only sets a size or a space, such as `\bodysize`. */
  layoutOnly: boolean;
}

const MAX_PROBLEMS = 20;
const MAX_DEPTH = 60;

const words = (text: string): string[] => text.trim().split(/\s+/);

/** Commands that only make text, and that every document may use. */
const TEXT_COMMANDS = new Set([
  ...words(String.raw`& % $ # _ { } , ; : ! - / ' " ^ ~ = . ( )`),
  "`",
  "\\",
  " ",
  "\n",
  ...words(`item textbf textit textsl textsc emph underline href url nolinkurl mbox
    ldots dots textellipsis textbar textasciitilde textasciicircum textasciigrave textbackslash
    textless textgreater textendash textemdash textquoteleft textquoteright textquotedblleft
    textquotedblright textquotesingle textbullet textperiodcentered textdegree textregistered
    texttrademark copyright textcopyright texteuro pounds textsterling S P dag ddag
    textsuperscript textsubscript slash space quad enspace thinspace nobreakspace
    c v u H k r d b t ae AE oe OE aa AA o O l L ss i j dh DH dj DJ ng NG th TH
    LaTeX TeX cdot times div pm sim simeq approx neq leq geq le ge ll gg infty to rightarrow
    leftarrow leftrightarrow uparrow downarrow Rightarrow bullet circ star ast mid vert
    alpha beta gamma delta epsilon lambda mu pi rho sigma tau phi omega Delta Sigma Omega
    log ln sqrt frac sum mathrm mathbf mathit text`),
]);

/** Environments that every document may use, without options. */
const TEXT_ENVIRONMENTS = new Set(["itemize", "enumerate", "description"]);
const TABLE_ENVIRONMENTS = /^(?:tab|array|longtable|align|matrix)/;

/** Read, write or run something, or change what later text means. */
const FORBIDDEN =
  /^(?:input|include|includeonly|InputIfFileExists|IfFileExists|verbatiminput|lstinputlisting|includepdf|import|subfile|bibliography|usepackage|RequirePackage|documentclass|LoadClass|PassOptions.*|x?e?g?def|let|futurelet|global|long|outer|protected|csname|endcsname|expandafter|noexpand|unexpanded|scantokens|catcode|lccode|uccode|sfcode|mathcode|activechar|makeatletter|makeatother|openin|openout|closein|closeout|read|readline|write|immediate|special|direct.*|late.*|lua.*|pdf.*|if.*|unless|else|fi|or|loop|repeat|iterate|shipout|output|every.*|new(?!line$|page$).*|renew.*|provide.*|Declare.*|New.*|Renew.*|Provide.*|AtBegin.*|AtEnd.*|AddTo.*|verb|endinput|end|begingroup|endgroup|bgroup|egroup|aftergroup|afterassignment|message|errmessage|typeout|show.*|font|fontdimen|char|string|meaning|the|jobname|primitive|ShellEscape|batchmode|scrollmode|errorstopmode|nonstopmode|romannumeral|number|uppercase|lowercase|count|dimen|skip|toks|advance|multiply|divide)$/;
const FORBIDDEN_ENVIRONMENTS = /^(?:document|verbatim|filecontents|lstlisting|comment|luacode)/;

/** Layout commands whose `{…}` parts are layout too, and not text. */
const LAYOUT_PARTS: Readonly<Record<string, number>> = {
  vspace: 1,
  hspace: 1,
  addvspace: 1,
  fontsize: 2,
  fontfamily: 1,
  fontseries: 1,
  fontshape: 1,
  fontencoding: 1,
  usefont: 4,
  linespread: 1,
  setlength: 2,
  addtolength: 2,
  setcounter: 2,
  addtocounter: 2,
  color: 1,
  textcolor: 1,
  colorbox: 1,
  pagecolor: 1,
  raisebox: 1,
  rule: 2,
  parbox: 1,
  makebox: 0,
  hypersetup: 1,
  pagestyle: 1,
  thispagestyle: 1,
  includegraphics: 1,
  multicolumn: 2,
  cline: 1,
};
const ENVIRONMENT_PARTS: Readonly<Record<string, number>> = {
  tabular: 1,
  "tabular*": 2,
  tabularx: 2,
  tabulary: 2,
  longtable: 1,
  array: 1,
  minipage: 1,
  multicols: 1,
  adjustwidth: 2,
  list: 2,
};

/** Commands that set a size, a space or a font, to tell what a command of the owner's is for. */
const SETS_LAYOUT =
  /\\(?:fontsize|selectfont|fontfamily|linespread|vspace|hspace|vskip|hskip|kern|tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge|setlength|addtolength|baselineskip|color)(?![A-Za-z])/;

/** Commands a bare length may follow, as in `\\vskip 5pt` or `\\parindent=0pt`. */
const TAKES_LENGTH =
  /^(?:[vh]skip|m?kern|raise|lower|move(?:left|right)|[vh]size|[a-z]+(?:skip|indent|width|height|margin|sep|depth|offset))$/;
const LENGTH =
  /^\s*=?\s*-?(?:\d+\.?\d*|\.\d+)\s*(?:pt|em|ex|in|cm|mm|bp|pc|sp|fill?l?)(?![A-Za-z])/;

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < index; at = text.indexOf("\n", at + 1))
    line += 1;
  return line;
}

/** The end of the comment, command or character at `index`. */
function next(text: string, index: number): number {
  const char = text[index];
  if (char === "\\") {
    const letters = /^[A-Za-z]+/.exec(text.slice(index + 1, index + 65))?.[0].length ?? 0;
    return index + 1 + Math.max(1, letters);
  }
  if (char === "%") {
    const end = text.indexOf("\n", index);
    return end < 0 ? text.length : end;
  }
  return index + 1;
}

/** `text` with every comment blanked out, so that positions stay the same. */
function withoutComments(text: string): string {
  let out = "";
  for (let at = 0; at < text.length;) {
    const end = next(text, at);
    out += text[at] === "%" ? " ".repeat(end - at) : text.slice(at, end);
    at = end;
  }
  return out;
}

/** Skips spaces, comments and one line end: what LaTeX allows before a part of a command. */
function skipSpace(text: string, index: number): number {
  let at = index;
  let lineEnds = 0;
  while (at < text.length) {
    if (text[at] === "\n" && ++lineEnds > 1) return index;
    if (text[at] === "%") at = Math.min(next(text, at) + 1, text.length);
    else if (/\s/.test(text[at] ?? "")) at += 1;
    else break;
  }
  return at;
}

/** The end of the `{…}` or `[…]` that starts at `index`, or undefined when there is none. */
function groupEnd(text: string, index: number, open: "{" | "[" = "{"): number | undefined {
  if (text[index] !== open) return undefined;
  let depth = 0;
  for (let at = index; at < text.length; at = next(text, at)) {
    const char = text[at];
    if (char === "{") depth += 1;
    else if (char === "}" && --depth < 0) return undefined;
    if (depth === 0 && char === (open === "{" ? "}" : "]")) return at + 1;
  }
  return undefined;
}

/** The two parts of a document, or undefined when it has no `document` environment. */
export function splitDocument(source: string): DocumentParts | undefined {
  const plain = withoutComments(source);
  const begin = /\\begin\s*\{document\}/.exec(plain);
  if (begin === null) return undefined;
  const start = begin.index + begin[0].length;
  const end = /\\end\s*\{document\}/.exec(plain.slice(start));
  if (end === null) return undefined;
  return {
    layout: source.slice(0, start),
    content: source.slice(start, start + end.index),
    ending: source.slice(start + end.index),
  };
}

/** The commands a layout defines, whatever the owner named them. */
export function templateCommands(layout: string): TemplateCommand[] {
  const text = withoutComments(layout);
  const found = new Map<string, TemplateCommand>();
  const add = (name: string, parts: number, optional: boolean, from: number): void => {
    const start = skipSpace(text, from);
    const body = text.slice(start, groupEnd(text, start) ?? start);
    const links = [...body.matchAll(/\\(?:href|url|nolinkurl)\s*\{\s*#(\d)\s*\}/g)].map(
      ([, position]) => Number(position) - 1 - (optional ? 1 : 0),
    );
    const layoutOnly = parts === 0 && SETS_LAYOUT.test(body) && !/\\(?:begin|end)\b/.test(body);
    found.set(name, { name, parts, optional, links: links.filter((i) => i >= 0), layoutOnly });
  };
  const defined =
    /\\(?:(?:re)?newcommand|providecommand|DeclareRobustCommand)\s*\*?\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))\s*(?:\[(\d)\])?\s*(\[)?/g;
  for (const match of text.matchAll(defined)) {
    const name = match[1] ?? match[2] ?? "";
    let end = match.index + match[0].length;
    const optional = match[4] !== undefined;
    if (optional) end = groupEnd(text, end - 1, "[") ?? end;
    add(name, Number(match[3] ?? 0) - (optional ? 1 : 0), optional, end);
  }
  for (const match of text.matchAll(/\\[egx]?def\s*\\([A-Za-z]+)((?:#\d)*)\s*(?=\{)/g)) {
    add(match[1] ?? "", (match[2] ?? "").length / 2, false, match.index + match[0].length);
  }
  const documentCommand =
    /\\(?:New|Renew|Provide|Declare)DocumentCommand\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
  for (const match of text.matchAll(documentCommand)) {
    const kinds = (match[3] ?? "").replace(/\{[^{}]*\}/g, "").replace(/[\s+!>]/g, "");
    const parts = [...kinds].filter((kind) => kind === "m").length;
    add(match[1] ?? match[2] ?? "", parts, /[oO]/.test(kinds), match.index + match[0].length);
  }
  return [...found.values()];
}

function templateEnvironments(layout: string): Set<string> {
  const pattern =
    /\\(?:(?:re)?newenvironment|(?:New|Renew)DocumentEnvironment)\s*\*?\s*\{([A-Za-z]+\*?)\}/g;
  return new Set([...withoutComments(layout).matchAll(pattern)].map(([, name]) => name ?? ""));
}

/** What is wrong with a document as a template: it has to have the parts Holt works with. */
export function checkTemplate(source: string): TemplateProblem[] {
  const parts = splitDocument(source);
  if (parts === undefined) {
    return [{ line: null, message: "The document needs \\begin{document} and \\end{document}." }];
  }
  if (!/\\documentclass(?![A-Za-z])/.test(withoutComments(parts.layout))) {
    return [{ line: null, message: "The document needs a \\documentclass line." }];
  }
  return [];
}

/**
 * One use of layout in content: the command and the parts that are layout, without spaces, such
 * as `\vspace{1pt}` or `\begin{itemize}[leftmargin=0in]`. `end` is where it ends.
 */
function layoutUse(
  text: string,
  index: number,
  name: string,
  environment?: string,
): { key: string; end: number } {
  let end = next(text, index);
  let parts = LAYOUT_PARTS[name] ?? 0;
  if (environment !== undefined) {
    end = groupEnd(text, skipSpace(text, end)) ?? end;
    parts = ENVIRONMENT_PARTS[environment] ?? 0;
  } else if (text[end] === "*") {
    end += 1;
  }
  const option = (): void => {
    end = groupEnd(text, skipSpace(text, end), "[") ?? end;
  };
  option();
  for (; parts > 0; parts -= 1) {
    end = groupEnd(text, skipSpace(text, end)) ?? end;
    option();
  }
  if (TAKES_LENGTH.test(name)) end += LENGTH.exec(text.slice(end, end + 40))?.[0].length ?? 0;
  return { key: text.slice(index, end).replace(/\s+/g, ""), end };
}

function environmentName(text: string, index: number): string | undefined {
  const start = skipSpace(text, next(text, index));
  const end = groupEnd(text, start);
  return end === undefined ? undefined : text.slice(start + 1, end - 1).trim();
}

/** How often the owner's content uses each piece of layout. */
function layoutUses(content: string): Map<string, number> {
  const uses = new Map<string, number>();
  const text = withoutComments(content);
  for (let at = 0; at < text.length; at = next(text, at)) {
    if (text[at] !== "\\") continue;
    const name = text.slice(at + 1, next(text, at));
    const { key } = layoutUse(
      text,
      at,
      name,
      name === "begin" ? environmentName(text, at) : undefined,
    );
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  return uses;
}

const LINK = /^(?:https?:\/\/|mailto:)(?:[^\s{}\\%#]|\\[%#&_~])+$/i;

/**
 * Builds a document from the owner's `base` (their template, or the present version of a
 * document) and a model's output: either content only, or a whole document, whose first part
 * must then be the owner's, unchanged. The result always holds the owner's own first part.
 */
export function applyModelOutput(base: string, output: string): TemplateResult {
  const owner = splitDocument(base);
  if (owner === undefined) return { ok: false, problems: checkTemplate(base) };
  const text = output.replace(/\r\n?/g, "\n");
  const whole = splitDocument(text);
  let content = text;
  if (whole !== undefined) {
    const changed = changedLayoutLine(owner.layout, whole.layout);
    if (changed !== undefined) {
      const message = "The layout above \\begin{document} is yours and was changed.";
      return { ok: false, problems: [{ line: changed, message }] };
    }
    content = whole.content;
  }
  content = content.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const { problems, warnings } = checkContent(owner, content);
  const offset = lineAt(owner.layout, owner.layout.length);
  const placed = (list: TemplateProblem[]): TemplateProblem[] =>
    list.slice(0, MAX_PROBLEMS).map(({ line, message }) => ({
      line: line === null ? null : line + offset,
      message,
    }));
  if (problems.length > 0) return { ok: false, problems: placed(problems) };
  return {
    ok: true,
    source: `${owner.layout}\n${content}\n${owner.ending}`,
    warnings: placed(warnings),
  };
}

/** The first line that differs, apart from spaces at line ends. */
function changedLayoutLine(before: string, after: string): number | undefined {
  const lines = (text: string): string[] =>
    text
      .replace(/\r\n?/g, "\n")
      .trimStart()
      .split("\n")
      .map((line) => line.trimEnd());
  const old = lines(before);
  const now = lines(after);
  for (let index = 0; index < Math.max(old.length, now.length); index += 1) {
    if (old[index] !== now[index]) return index + 1;
  }
  return undefined;
}

function checkContent(
  owner: DocumentParts,
  text: string,
): { problems: TemplateProblem[]; warnings: TemplateProblem[] } {
  const problems: TemplateProblem[] = [];
  const warnings: TemplateProblem[] = [];
  const report = (index: number, message: string): void => {
    problems.push({ line: lineAt(text, index), message });
  };
  const commands = new Map(templateCommands(owner.layout).map((entry) => [entry.name, entry]));
  const environments = templateEnvironments(owner.layout);
  const allowed = layoutUses(owner.content);
  const used = new Map<string, number>();
  const ownerLines = new Set(owner.content.split(/\r?\n/).map((line) => line.trim()));
  /** A line the owner wrote may stay as it is, whatever is in it. */
  const isOwnerLine = (index: number): boolean => {
    const end = text.indexOf("\n", index);
    const line = text.slice(text.lastIndexOf("\n", index - 1) + 1, end < 0 ? undefined : end);
    return ownerLines.has(line.trim());
  };
  /** Link addresses are checked as a whole, and then passed over. */
  const passed = new Map<number, number>();
  const checkLink = (start: number, end: number): void => {
    const address = text.slice(start + 1, end - 1).trim();
    const own = /^\\([A-Za-z]+)(?:\{\})?(?:[A-Za-z0-9/_.-]|\\[%#&_~])*$/.exec(address);
    const isOwn = own !== null && commands.get(own[1] ?? "")?.parts === 0;
    if (!isOwn && !LINK.test(address) && !owner.content.includes(`{${address}}`)) {
      report(start, "A link must be a plain http, https or mailto address.");
    }
    passed.set(start, end);
  };
  const useLayout = (index: number, name: string, environment?: string): number => {
    const { key, end } = layoutUse(text, index, name, environment);
    const limit = allowed.get(key);
    if (limit === undefined) {
      report(index, `${key.slice(0, 80)} is not part of your layout.`);
      return end;
    }
    const count = (used.get(key) ?? 0) + 1;
    used.set(key, count);
    if (count === limit + 1) {
      const message = `${key.slice(0, 80)} is used more often than in your document.`;
      warnings.push({ line: lineAt(text, index), message });
    }
    return end;
  };

  const open: { kind: "{" | "$" | "env"; name: string; index: number }[] = [];
  const inMath = (): boolean => open.some(({ kind }) => kind === "$");
  // TeX reads ^^5c as a backslash before anything else, so it could hide a command.
  for (const { index } of text.matchAll(/\^\^/g)) {
    report(index, "^^ is not allowed.");
    if (problems.length >= MAX_PROBLEMS) break;
  }
  const toggleMath = (index: number): void => {
    if (open.at(-1)?.kind === "$") open.pop();
    else if (inMath()) report(index, "A $ is inside { } that the first $ is not in.");
    else open.push({ kind: "$", name: "$", index });
  };

  for (let at = 0; at < text.length && problems.length < MAX_PROBLEMS;) {
    const char = text[at] ?? "";
    const end = next(text, at);
    if (open.length > MAX_DEPTH) {
      report(at, "The content is nested too deeply.");
      break;
    }
    if (passed.has(at)) {
      at = passed.get(at) ?? end;
      continue;
    }
    if (char !== "\\") {
      if (char === "%") {
        const before = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
        const isComment = before.trim() === "" || text.slice(at + 1, end).trim() === "";
        if (!isComment && !isOwnerLine(at)) {
          report(at, "Write \\% for a percent sign. A plain % hides the rest of the line.");
        }
      } else if (char === "{") {
        open.push({ kind: "{", name: "{", index: at });
      } else if (char === "}") {
        if (open.at(-1)?.kind === "{") open.pop();
        else report(at, "This } closes nothing.");
      } else if (char === "$") {
        toggleMath(at);
      } else if ((char === "^" || char === "_") && !inMath()) {
        report(at, `Write ${char === "_" ? "\\_" : "\\^{}"} for a plain ${char}.`);
      } else if (char === "#") {
        report(at, "Write \\# for a plain #.");
      } else if (
        char === "&" &&
        !open.some(({ kind, name }) =>
          kind === "env" ? TABLE_ENVIRONMENTS.test(name) || environments.has(name) : false,
        )
      ) {
        report(at, "Write \\& for a plain &.");
      } else if (/\p{Cc}/u.test(char) && char !== "\n" && char !== "\t") {
        report(at, "There is an invisible control character here.");
      }
      at = end;
      continue;
    }

    const name = text.slice(at + 1, end);
    if (name === "begin" || name === "end") {
      const environment = environmentName(text, at);
      const after = groupEnd(text, skipSpace(text, end)) ?? end;
      if (environment === undefined) {
        report(at, `\\${name} needs the name of an environment.`);
        at = end;
      } else if (name === "end") {
        const last = open.at(-1);
        if (last?.kind === "env" && last.name === environment) open.pop();
        else report(at, `\\end{${environment.slice(0, 40)}} has no matching \\begin.`);
        at = after;
      } else {
        open.push({ kind: "env", name: environment, index: at });
        const hasOption = text[skipSpace(text, after)] === "[";
        if (FORBIDDEN_ENVIRONMENTS.test(environment)) {
          report(at, `\\begin{${environment.slice(0, 40)}} is not allowed in content.`);
          at = after;
        } else if (
          environments.has(environment) ||
          (TEXT_ENVIRONMENTS.has(environment) && !hasOption)
        ) {
          at = after;
        } else {
          at = useLayout(at, name, environment);
        }
      }
      continue;
    }

    const own = commands.get(name);
    if (own !== undefined) {
      let part = end;
      if (own.optional) part = groupEnd(text, skipSpace(text, part), "[") ?? part;
      for (let index = 0; index < own.parts; index += 1) {
        const start = skipSpace(text, part);
        const close = groupEnd(text, start);
        if (close === undefined) {
          const count = own.parts === 1 ? "1 {…} part" : `${String(own.parts)} {…} parts`;
          report(at, `\\${name} needs ${count} and has ${String(index)}.`);
          break;
        }
        if (own.links.includes(index)) checkLink(start, close);
        part = close;
      }
      if (own.layoutOnly) useLayout(at, name);
    } else if (FORBIDDEN.test(name)) {
      if (!isOwnerLine(at)) report(at, `\\${name} is not allowed in content.`);
    } else if (name === "href" || name === "url" || name === "nolinkurl") {
      const start = skipSpace(text, end);
      const close = groupEnd(text, start);
      if (close === undefined) report(at, `\\${name} needs an address in { }, with \\% for a %.`);
      else checkLink(start, close);
    } else if (name === "(" || name === ")") {
      toggleMath(at);
    } else if (
      !TEXT_COMMANDS.has(name) ||
      (name === "\\" && /^\s*[*[]/.test(text.slice(end, end + 20)))
    ) {
      at = useLayout(at, name);
      continue;
    }
    at = end;
  }

  for (const { kind, name, index } of open) {
    if (problems.length >= MAX_PROBLEMS) break;
    report(
      index,
      kind === "env"
        ? `\\begin{${name.slice(0, 40)}} is never ended.`
        : `This ${name} is never closed.`,
    );
  }
  if (text.trim() === "") problems.push({ line: null, message: "There is no content." });
  return { problems, warnings };
}

const ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\textbackslash{}",
  "{": "\\{",
  "}": "\\}",
  $: "\\$",
  "&": "\\&",
  "#": "\\#",
  _: "\\_",
  "%": "\\%",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "<": "\\textless{}",
  ">": "\\textgreater{}",
  "|": "\\textbar{}",
  "`": "\\textasciigrave{}",
  // Otherwise an option after \\ or \item.
  "[": "{[}",
  "]": "{]}",
  "\u00a0": "~",
  "\u2011": "-",
  "\u2212": "$-$",
  "\u2192": "$\\rightarrow$",
  "\u2190": "$\\leftarrow$",
  "\u2248": "$\\approx$",
  "\u2260": "$\\neq$",
  "\u2264": "$\\leq$",
  "\u2265": "$\\geq$",
};

const ESCAPED = new RegExp(
  `[${Object.keys(ESCAPES)
    .join("")
    .replace(/[\\\]^[]/g, "\\$&")}]`,
  "g",
);

/**
 * Plain text as LaTeX that prints it: every character with a meaning in LaTeX is escaped, and
 * all space becomes single spaces, so the result fits in any `{…}` part of a command.
 */
export function escapeLatex(text: string): string {
  return (
    text
      .normalize("NFC")
      .replace(/[ \t\r\n\f\v\u2028\u2029]+/g, " ")
      // Control characters and invisible marks have no glyph.
      .replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "")
      .replace(ESCAPED, (char) => ESCAPES[char] ?? char)
      // A plain " prints as a closing quote.
      .replace(/(^|[\s(\u2013\u2014-])"/g, "$1``")
      .replaceAll('"', "''")
      // LaTeX joins two hyphens into a dash.
      .replace(/-(?=-)/g, "-{}")
  );
}
