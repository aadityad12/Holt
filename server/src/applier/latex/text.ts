/**
 * The words of a LaTeX document: what a reader sees, one paragraph, bullet or table cell on a
 * line. The claim flags, the comparison of versions and the questions read this. It leaves out
 * link addresses, sizes and lengths, and it knows the commands the document's layout defines.
 */
import {
  environmentName,
  groupEnd,
  layoutUse,
  next,
  skipSpace,
  splitDocument,
  templateCommands,
  withoutComments,
  type TemplateCommand,
} from "./template.js";

const MAX_DEPTH = 60;

const ACCENTS: Readonly<Record<string, string>> = {
  "`": "\u0300",
  "'": "\u0301",
  "^": "\u0302",
  "~": "\u0303",
  "=": "\u0304",
  u: "\u0306",
  ".": "\u0307",
  '"': "\u0308",
  r: "\u030a",
  H: "\u030b",
  v: "\u030c",
  d: "\u0323",
  c: "\u0327",
  k: "\u0328",
  b: "\u0331",
};

const SYMBOLS: Readonly<Record<string, string>> = {
  ss: "ß",
  ae: "æ",
  AE: "Æ",
  oe: "œ",
  OE: "Œ",
  aa: "å",
  AA: "Å",
  o: "ø",
  O: "Ø",
  l: "ł",
  L: "Ł",
  i: "i",
  j: "j",
  dh: "ð",
  DH: "Ð",
  dj: "đ",
  DJ: "Đ",
  th: "þ",
  TH: "Þ",
  ng: "ŋ",
  NG: "Ŋ",
  ldots: "…",
  dots: "…",
  textellipsis: "…",
  textbar: "|",
  textasciitilde: "~",
  textasciicircum: "^",
  textasciigrave: "`",
  textbackslash: "\\",
  textless: "<",
  textgreater: ">",
  textendash: "–",
  textemdash: "—",
  textquoteleft: "‘",
  textquoteright: "’",
  textquotedblleft: "“",
  textquotedblright: "”",
  textquotesingle: "'",
  textbullet: "•",
  textperiodcentered: "·",
  textdegree: "°",
  textregistered: "®",
  texttrademark: "™",
  copyright: "©",
  textcopyright: "©",
  texteuro: "€",
  pounds: "£",
  textsterling: "£",
  slash: "/",
  LaTeX: "LaTeX",
  TeX: "TeX",
  cdot: "·",
  times: "×",
  pm: "±",
  sim: "~",
  approx: "≈",
  neq: "≠",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  bullet: "•",
};

const HEADING = /^(?:part|chapter|(?:sub)*section|(?:sub)?paragraph)$/;
const LINE_END = /^(?:par|newline|newpage|clearpage|(?:small|med|big)skip)$/;
const SPACE = /\s+/y;

function convert(
  text: string,
  commands: ReadonlyMap<string, TemplateCommand>,
  depth: number,
): string {
  if (depth > MAX_DEPTH) return " ";
  let out = "";
  let at = 0;
  /** The `{…}` part after `at`, as words, and `at` moved past it. */
  const part = (open: "{" | "[" = "{"): string => {
    const start = skipSpace(text, at);
    const end = groupEnd(text, start, open);
    if (end === undefined) return "";
    at = end;
    return convert(text.slice(start + 1, end - 1), commands, depth + 1);
  };
  const skipPart = (open: "{" | "[" = "{"): void => {
    at = groupEnd(text, skipSpace(text, at), open) ?? at;
  };

  while (at < text.length) {
    const char = text[at] ?? "";
    if (char !== "\\") {
      SPACE.lastIndex = at;
      const space = SPACE.exec(text)?.[0];
      if (space !== undefined) {
        // One line end is a space, an empty line is a new paragraph.
        out += /\n[^\S\n]*\n/.test(space) ? "\n" : " ";
        at += space.length;
        continue;
      }
      if (char === "~") out += " ";
      else if (char === "&") out += "\n";
      else if (!"{}$".includes(char)) out += char;
      at += 1;
      continue;
    }
    const start = at;
    at = next(text, start);
    const name = text.slice(start + 1, at);
    const own = commands.get(name);
    const accent = ACCENTS[name];
    const symbol = SYMBOLS[name];
    if (own !== undefined) out += ownCommand(own, part, skipPart);
    else if (name === "begin" || name === "end") {
      const environment = environmentName(text, start);
      if (name === "begin") at = layoutUse(text, start, name, environment).end;
      else skipPart();
      out += "\n";
    } else if (name === "\\") {
      if (text[at] === "*") at += 1;
      skipPart("[");
      out += "\n";
    } else if (name === "item") out += `\n- ${part("[")} `;
    else if (HEADING.test(name)) {
      if (text[at] === "*") at += 1;
      skipPart("[");
      out += `\n# ${part()}\n`;
    } else if (name === "href" || name === "url" || name === "nolinkurl") skipPart();
    else if (accent !== undefined) {
      let letter = part();
      if (letter === "" && text[at] !== "{") {
        at = skipSpace(text, at);
        letter = text[at] ?? "";
        at += 1;
      }
      out += letter.slice(0, 1) + accent + letter.slice(1);
    } else if (symbol !== undefined) {
      out += symbol;
      // LaTeX takes the spaces after a command as its end.
      at = skipSpace(text, at);
    } else if (/^[%$&#_{}]$/.test(name)) out += name;
    else if (LINE_END.test(name)) out += "\n";
    else if (/^[A-Za-z]/.test(name)) {
      at = layoutUse(text, start, name).end;
      if (/^(?:hfill|quad|qquad|enspace|space)$/.test(name)) out += " ";
    } else if (!/^[-/!()[\]]$/.test(name)) out += " ";
  }
  return out;
}

/** A command of the layout: each of its parts on a line of its own, and links left out. */
function ownCommand(
  own: TemplateCommand,
  part: (open?: "{" | "[") => string,
  skipPart: (open?: "{" | "[") => void,
): string {
  if (own.layoutOnly) return "";
  const isBlock = /\\(?:begin|end|item)(?![A-Za-z])/.test(own.body);
  if (own.parts === 0) return isBlock ? "\n" : own.body.includes("\\") ? "" : own.body;
  let out = /\\item(?![A-Za-z])/.test(own.body) ? "\n- " : "\n";
  if (own.optional) out += `${part("[")} `;
  for (let index = 0; index < own.parts; index += 1) {
    if (own.links.includes(index)) {
      skipPart();
      continue;
    }
    // "\textbf{#1:} #2" makes the first part a label of the second.
    const position = index + 1 + (own.optional ? 1 : 0);
    const isLabel = new RegExp(`#${String(position)}\\}*\\s*:`).test(own.body);
    out += `${part()}${isLabel ? ": " : "\n"}`;
  }
  return out;
}

/** The words of a whole document, or of content without a layout. */
export function latexText(source: string): string {
  const parts = splitDocument(source);
  const commands = new Map(
    templateCommands(parts?.layout ?? "").map((entry) => [entry.name, entry]),
  );
  return convert(withoutComments(parts?.content ?? source), commands, 0)
    .replaceAll("---", "—")
    .replaceAll("--", "–")
    .replaceAll("``", "“")
    .replaceAll("''", "”")
    .normalize("NFC")
    .split("\n")
    .map((line) =>
      line
        .replace(/\s+/g, " ")
        .replace(/ (?=[,.;:!?)])/g, "")
        .trim(),
    )
    .filter((line) => line !== "" && line !== "-")
    .join("\n");
}

/**
 * The words of a template that is the owner's own: its text, and what they keep in commands
 * without parts, such as `\newcommand{\phone}{…}`.
 */
export function templateText(source: string): string {
  const kept = templateCommands(splitDocument(source)?.layout ?? "")
    .filter(({ parts, layoutOnly, body }) => parts === 0 && !layoutOnly && !body.includes("\\"))
    .map(({ body }) => body);
  return [latexText(source), ...kept].join("\n");
}
