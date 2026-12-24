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
    }
  | {
      ok: false;
      problems: TemplateProblem[];
      /** The document that `line` counts in, to show the model. Never stored or compiled. */
      refused: string;
    };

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
  /** What it stands for, with `#1` for its first part. */
  body: string;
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

/** List environments that may be used directly when the template uses them. */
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

/** Standalone switches and commands whose following group is document text. */
const TEXT_AFTER_LAYOUT =
  /^(?:part|chapter|(?:sub)*section|(?:sub)?paragraph|par|newline|linebreak|hfill|vfill|(?:small|med|big)skip|tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge|[a-z]+shape|[a-z]+series|rmfamily|sffamily|ttfamily|normalfont|selectfont|centering|raggedright|raggedleft|noindent|leavevmode)$/;

/** Commands that set a size, a space or a font, to tell what a command of the owner's is for. */
const SETS_LAYOUT =
  /\\(?:fontsize|selectfont|fontfamily|linespread|vspace|hspace|vskip|hskip|kern|tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge|scshape|itshape|slshape|upshape|bfseries|mdseries|rmfamily|sffamily|ttfamily|normalfont|centering|raggedleft|raggedright|setlength|addtolength|baselineskip|color)(?![A-Za-z])/;

/** Commands a bare length may follow, as in `\\vskip 5pt` or `\\parindent=0pt`. */
const TAKES_LENGTH =
  /^(?:[vh]skip|m?kern|raise|lower|move(?:left|right)|[vh]size|[a-z]+(?:skip|indent|width|height|margin|sep|depth|offset))$/;
const DIMENSION = String.raw`[+-]?(?:(?:\d+\.?\d*|\.\d+)\s*(?:pt|em|ex|in|cm|mm|bp|pc|sp|fil{1,3})(?![A-Za-z])|\\[A-Za-z]+)`;
const LENGTH = new RegExp(
  String.raw`^\s*=?\s*${DIMENSION}(?:\s*(?:plus|minus)\s*${DIMENSION}){0,2}`,
);

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < index; at = text.indexOf("\n", at + 1))
    line += 1;
  return line;
}

/** The end of the comment, command or character at `index`. */
export function next(text: string, index: number): number {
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
export function withoutComments(text: string): string {
  let out = "";
  for (let at = 0; at < text.length;) {
    const end = next(text, at);
    out += text[at] === "%" ? " ".repeat(end - at) : text.slice(at, end);
    at = end;
  }
  return out;
}

/** Skips spaces, comments and one line end: what LaTeX allows before a part of a command. */
export function skipSpace(text: string, index: number): number {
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
export function groupEnd(text: string, index: number, open: "{" | "[" = "{"): number | undefined {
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
  let depth = 0;
  let start: number | undefined;
  for (let at = 0; at < source.length; at = next(source, at)) {
    if (source[at] === "{") depth += 1;
    else if (source[at] === "}") depth -= 1;
    else if (depth === 0 && source[at] === "\\") {
      const after = next(source, at);
      const command = source.slice(at + 1, after);
      if (command !== (start === undefined ? "begin" : "end")) continue;
      const argument = skipSpace(source, after);
      if (!source.startsWith("{document}", argument)) continue;
      if (start === undefined) start = argument + "{document}".length;
      else
        return {
          layout: source.slice(0, start),
          content: source.slice(start, at),
          ending: source.slice(at),
        };
    }
  }
  return undefined;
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
    found.set(name, {
      name,
      parts,
      optional,
      links: links.filter((i) => i >= 0),
      layoutOnly,
      body: body.slice(1, -1),
    });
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

function templateEnvironments(layout: string): Map<string, number> {
  const pattern =
    /\\((?:re)?newenvironment|(?:New|Renew)DocumentEnvironment)\s*\*?\s*\{([A-Za-z]+\*?)\}\s*(?:\[(\d)\])?/g;
  const text = withoutComments(layout);
  return new Map(
    [...text.matchAll(pattern)].map((match) => {
      const [, kind, name, count] = match;
      const start = skipSpace(text, match.index + match[0].length);
      const option = text[start] === "[";
      const signature = text.slice(start + 1, (groupEnd(text, start) ?? start) - 1);
      const parts = kind?.endsWith("DocumentEnvironment")
        ? (signature.replace(/\{[^{}]*\}/g, "").match(/m/g)?.length ?? 0)
        : Number(count ?? 0) - Number(option);
      return [name ?? "", parts];
    }),
  );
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
export function layoutUse(
  text: string,
  index: number,
  name: string,
  environment?: string,
  customParts?: number,
): { key: string; end: number } {
  let end = next(text, index);
  let parts = Object.hasOwn(LAYOUT_PARTS, name) ? LAYOUT_PARTS[name]! : 0;
  if (environment !== undefined) {
    end = groupEnd(text, skipSpace(text, end)) ?? end;
    parts =
      customParts ??
      (Object.hasOwn(ENVIRONMENT_PARTS, environment) ? ENVIRONMENT_PARTS[environment]! : 0);
  } else if (text[skipSpace(text, end)] === "*") {
    end = skipSpace(text, end) + 1;
  }
  const option = (): void => {
    for (let close; (close = groupEnd(text, skipSpace(text, end), "[")) !== undefined;) end = close;
  };
  option();
  for (; parts > 0; parts -= 1) {
    end = groupEnd(text, skipSpace(text, end)) ?? end;
    option();
  }
  // A comment may stand between a command and its length.
  if (TAKES_LENGTH.test(name))
    end += LENGTH.exec(withoutComments(text.slice(end)))?.[0].length ?? 0;
  return { key: withoutComments(text.slice(index, end)).trimEnd(), end };
}

export function environmentName(text: string, index: number): string | undefined {
  const start = skipSpace(text, next(text, index));
  const end = groupEnd(text, start);
  return end === undefined ? undefined : text.slice(start + 1, end - 1).trim();
}

/** How often the owner's content uses each piece of layout. */
function layoutUses(
  content: string,
  environments: ReadonlyMap<string, number>,
  commands: ReadonlyMap<string, TemplateCommand>,
): Map<string, number> {
  const uses = new Map<string, number>();
  const text = withoutComments(content);
  const scope: string[] = [];
  for (let at = 0; at < text.length; at = next(text, at)) {
    if (text[at] === "{") scope.push("{");
    if (text[at] === "}") scope.pop();
    if (text[at] !== "\\") continue;
    const name = text.slice(at + 1, next(text, at));
    const environment = name === "begin" ? environmentName(text, at) : undefined;
    if (environment !== undefined) scope.push(environment);
    if (name === "end") scope.pop();
    const { key } = protectedUse(text, at, name, environment, environments);
    const scoped = layoutKey(key, name, commands, scope);
    uses.set(scoped, (uses.get(scoped) ?? 0) + 1);
  }
  return uses;
}

/** Font and spacing changes stay within the owner’s group or environment. */
function layoutKey(
  key: string,
  name: string,
  commands: ReadonlyMap<string, TemplateCommand>,
  scope: readonly string[],
): string {
  return commands.get(name)?.layoutOnly ||
    SETS_LAYOUT.test(`\\${name}`) ||
    TAKES_LENGTH.test(name) ||
    Object.hasOwn(LAYOUT_PARTS, name)
    ? JSON.stringify([key, scope])
    : key;
}

/** Treat unknown arguments as layout until their syntax is known. */
function protectedUse(
  text: string,
  index: number,
  name: string,
  environment: string | undefined,
  environments: ReadonlyMap<string, number>,
): { key: string; end: number } {
  const known = layoutUse(text, index, name, environment, environments.get(environment ?? ""));
  if (
    environment !== undefined ||
    Object.hasOwn(LAYOUT_PARTS, name) ||
    TEXT_AFTER_LAYOUT.test(name) ||
    TEXT_COMMANDS.has(name) ||
    TAKES_LENGTH.test(name)
  )
    return known;
  let end = known.end;
  for (;;) {
    const close = groupEnd(text, skipSpace(text, end));
    if (close === undefined) break;
    end = close;
  }
  return { key: withoutComments(text.slice(index, end)).trimEnd(), end };
}

/** The owner's actual values for the arguments that a macro uses as layout. */
function fixedInvocations(
  content: string,
  commands: ReadonlyMap<string, TemplateCommand>,
  locked: ReadonlyMap<string, Set<number>>,
): Set<string> {
  const allowed = new Set<string>();
  const text = withoutComments(content);
  for (let at = 0; at < text.length; at = next(text, at)) {
    if (text[at] !== "\\") continue;
    let end = next(text, at);
    const name = text.slice(at + 1, end);
    const fixed = locked.get(name);
    const macro = commands.get(name);
    if (macro === undefined || !fixed?.size) continue;
    const values: string[] = [];
    for (let i = 1; i <= macro.parts + Number(macro.optional); i += 1) {
      const start = skipSpace(text, end);
      const close = groupEnd(text, start, macro.optional && i === 1 ? "[" : "{");
      if (fixed.has(i)) values.push(close === undefined ? "" : text.slice(start, close));
      end = close ?? end;
    }
    allowed.add(JSON.stringify([name, values]));
  }
  return allowed;
}

/** Template arguments that are passed to layout commands, including through another macro. */
function layoutArguments(
  commands: ReadonlyMap<string, TemplateCommand>,
): ReadonlyMap<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let changed: boolean;
  do {
    changed = false;
    for (const { name, body } of commands.values()) {
      const locked = result.get(name) ?? new Set<number>();
      for (let at = 0; at < body.length; at = next(body, at)) {
        if (body[at] !== "\\") continue;
        const call = body.slice(at + 1, next(body, at));
        const own = commands.get(call);
        let end = next(body, at);
        const mark = (text: string): void => {
          for (const [, digit] of text.matchAll(/#([1-9])/g)) {
            const index = Number(digit);
            if (!locked.has(index)) changed = true;
            locked.add(index);
          }
        };
        if (own !== undefined) {
          const indexes = result.get(call);
          for (let i = 1; i <= own.parts + Number(own.optional); i += 1) {
            const start = skipSpace(body, end);
            const option = own.optional && i === 1;
            end = groupEnd(body, start, option ? "[" : "{") ?? end;
            if (indexes?.has(i)) mark(body.slice(start, end));
          }
        } else if (!TEXT_COMMANDS.has(call) && !TEXT_AFTER_LAYOUT.test(call)) {
          const env = call === "begin" ? environmentName(body, at) : undefined;
          end = layoutUse(body, at, call, env).end;
          // Unknown commands may interpret their arguments as dimensions, switches or names.
          if (!Object.hasOwn(LAYOUT_PARTS, call) && env === undefined) {
            for (;;) {
              const close = groupEnd(body, skipSpace(body, end));
              if (close === undefined) break;
              end = close;
            }
          }
          const direct = end === next(body, at) ? /^\s*=?\s*#[1-9]/.exec(body.slice(end)) : null;
          mark(body.slice(at, end) + (direct?.[0] ?? ""));
        }
      }
      result.set(name, locked);
    }
  } while (changed);
  return result;
}

const LINK = /^(?:https?:\/\/|mailto:)(?:[^\s{}\\%#]|\\[%#&_~])+$/i;

/**
 * Builds a document from the owner's `base` (their template, or the present version of a
 * document) and a model's output: either content only, or a whole document, whose first part
 * must then be the owner's, unchanged. The result always holds the owner's own first part.
 */
export function applyModelOutput(base: string, output: string): TemplateResult {
  const owner = splitDocument(base);
  if (owner === undefined) return { ok: false, problems: checkTemplate(base), refused: output };
  const text = output.replace(/\r\n?/g, "\n");
  const whole = splitDocument(text);
  let content = text;
  if (whole !== undefined) {
    const changed = changedLayoutLine(owner.layout, whole.layout);
    if (changed !== undefined) {
      const message = "The layout above \\begin{document} is yours and was changed.";
      return { ok: false, problems: [{ line: changed, message }], refused: text };
    }
    if (whole.ending !== owner.ending.replace(/\r\n?/g, "\n")) {
      const message = "The text from \\end{document} onward is yours and was changed.";
      return { ok: false, problems: [{ line: null, message }], refused: text };
    }
    content = whole.content;
  }
  content = content.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const problems = checkContent(owner, content);
  const offset = lineAt(owner.layout, owner.layout.length);
  const source = `${owner.layout}\n${content}\n${owner.ending}`;
  if (problems.length === 0) return { ok: true, source };
  return {
    ok: false,
    refused: source,
    problems: problems.slice(0, MAX_PROBLEMS).map(({ line, message }) => ({
      line: line === null ? null : line + offset,
      message,
    })),
  };
}

/** The first line that differs, accepting either kind of line ending. */
function changedLayoutLine(before: string, after: string): number | undefined {
  const lines = (text: string): string[] => text.replace(/\r\n?/g, "\n").split("\n");
  const old = lines(before);
  const now = lines(after);
  for (let index = 0; index < Math.max(old.length, now.length); index += 1) {
    if (old[index] !== now[index]) return index + 1;
  }
  return undefined;
}

function checkContent(owner: DocumentParts, text: string): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const report = (index: number, message: string): void => {
    problems.push({ line: lineAt(text, index), message });
  };
  const commands = new Map(templateCommands(owner.layout).map((entry) => [entry.name, entry]));
  const environments = templateEnvironments(owner.layout);
  const preamble = withoutComments(owner.layout);
  const locked = layoutArguments(commands);
  const allowed = layoutUses(owner.content, environments, commands);
  const fixedCalls = fixedInvocations(owner.content, commands, locked);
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
    const { key, end } = protectedUse(text, index, name, environment, environments);
    const scoped = layoutKey(
      key,
      name,
      commands,
      open.filter(({ kind }) => kind !== "$").map(({ name }) => name),
    );
    const limit = allowed.get(scoped);
    const opaque =
      environment === undefined &&
      !commands.has(name) &&
      !TEXT_AFTER_LAYOUT.test(name) &&
      !TEXT_COMMANDS.has(name) &&
      !TAKES_LENGTH.test(name) &&
      !Object.hasOwn(LAYOUT_PARTS, name);
    if (limit === undefined || (opaque && !isOwnerLine(index))) {
      report(index, `${key.slice(0, 80)} is not part of your layout.`);
      return end;
    }
    const count = (used.get(scoped) ?? 0) + 1;
    used.set(scoped, count);
    if (
      count > limit &&
      (commands.get(name)?.layoutOnly ||
        SETS_LAYOUT.test(`\\${name}`) ||
        (environment === undefined && !TEXT_AFTER_LAYOUT.test(name) && !TEXT_COMMANDS.has(name)))
    ) {
      report(index, `${key.slice(0, 80)} is used more often than in your layout.`);
      return end;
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
        if (text[at + 1] === "$") {
          report(at, "Use one $ on each side of inline math.");
          at += 2;
          continue;
        }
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
          TEXT_ENVIRONMENTS.has(environment) &&
          !hasOption &&
          !environments.has(environment) &&
          new RegExp(`\\\\begin\\s*\\{${environment}\\}(?!\\s*\\[)`).test(preamble)
        ) {
          at = after;
        } else {
          at = useLayout(at, name, environment);
        }
      }
      continue;
    }

    const own = commands.get(name);
    if (FORBIDDEN.test(name)) {
      report(at, `\\${name} is not allowed in content.`);
    } else if (own !== undefined) {
      let part = end;
      const fixed = locked.get(name);
      const fixedValues: string[] = [];
      if (own.optional) {
        const start = skipSpace(text, part);
        const close = groupEnd(text, start, "[");
        if (fixed?.has(1)) fixedValues.push(close === undefined ? "" : text.slice(start, close));
        part = close ?? part;
      }
      for (let index = 0; index < own.parts; index += 1) {
        const start = skipSpace(text, part);
        const close = groupEnd(text, start);
        if (close === undefined) {
          const count = own.parts === 1 ? "1 {…} part" : `${String(own.parts)} {…} parts`;
          report(at, `\\${name} needs ${count} and has ${String(index)}.`);
          break;
        }
        if (own.links.includes(index)) checkLink(start, close);
        if (fixed?.has(index + 1 + Number(own.optional)))
          fixedValues.push(text.slice(start, close));
        part = close;
      }
      if (
        fixedValues.length > 0 &&
        !fixedCalls.has(JSON.stringify([name, fixedValues.map(withoutComments)]))
      ) {
        report(at, `\\${name} has a changed layout argument.`);
      }
      if (own.layoutOnly) useLayout(at, name);
    } else if (name === "href" || name === "url" || name === "nolinkurl") {
      const start = skipSpace(text, end);
      const close = groupEnd(text, start);
      if (close === undefined) report(at, `\\${name} needs an address in { }, with \\% for a %.`);
      else checkLink(start, close);
    } else if (name === "(" || name === ")") {
      toggleMath(at);
    } else if (
      !TEXT_COMMANDS.has(name) ||
      ((name === "\\" || name === "item") && /[*[]/.test(text[skipSpace(text, end)] ?? ""))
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
  return problems;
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
