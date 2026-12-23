/**
 * Finds what a resume or cover letter names that the owner's profile does not: employers,
 * tools, schools and numbers. It reads the text alone, so it does not rely on the model that
 * wrote it, and it works the same for an edit by the owner. It flags; it never changes text.
 */
import type { ApplierClaimFlag, ApplierFormat } from "@holt/shared";
import { plain } from "./quotes.js";

const FLAG_LIMIT = 40;
const LINE_CHARS = 240;

/** Capitals that name nothing: headings, greetings, dates and the pronoun. */
const COMMON = new Set(
  (
    "a an the i i'm i've i'd i'll my me we our you your he she they it its this that these those " +
    "and or but nor so yet if as at by for from in into of on onto to up with within without over " +
    "after before while when where which who what why how since during through across between " +
    "also then thus however therefore additionally furthermore moreover finally first second third " +
    "next last here there both each every all any some most more many few no not only just " +
    "about above below summary profile objective overview highlights experience employment " +
    "work professional relevant additional selected education academic coursework courses skills " +
    "technical technologies tools languages frameworks libraries platforms projects project " +
    "leadership activities volunteer volunteering awards honors honours achievements certifications " +
    "certificates publications interests references contact email phone address website portfolio " +
    "links location date dates gpa resume cv cover letter re subject role position team company " +
    "dear hello hi hiring manager recruiter recruiting sir madam team sincerely regards best kind " +
    "warm respectfully faithfully yours thank thanks truly present current currently expected " +
    "january february march april may june july august september october november december " +
    "jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday " +
    "saturday sunday spring summer fall autumn winter"
  ).split(" "),
);

/** LaTeX without its commands, comments and preamble, so that only the words are left. */
function latexText(source: string): string {
  const start = source.indexOf("\\begin{document}");
  return (start < 0 ? source : source.slice(start + "\\begin{document}".length))
    .replace(/(^|[^\\])%.*$/gm, "$1")
    .replace(/\\(?:begin|end)\{[^}]*\}(?:\[[^\]]*\])?/g, "\n")
    .replace(/\\(?:section|subsection)\*?\{([^}]*)\}/g, "\n# $1\n")
    .replace(/\\item\b/g, "\n- ")
    .replace(/\\\\/g, "\n")
    .replace(/\\([%$&#_{}])/g, "$1")
    .replace(/\\[A-Za-z]+\*?(?:\[[^\]]*\])?/g, " ")
    .replace(/[{}]/g, " ");
}

/** Markdown links keep their words; addresses are dropped with them. */
function readable(source: string, format: ApplierFormat): string {
  const text = format === "latex" ? latexText(source) : source;
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>\n]*>/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\S+@\S+/g, " ");
}

/** One spelling of a word: "APIs" and "API", "Orchard's" and "orchard", "1,200" and "1200". */
function stem(word: string): string {
  const base = plain(word)
    .replace(/'s$/, "")
    .replace(/(\d),(?=\d{3})/g, "$1");
  return base.length > 3 && /[a-z]s$/.test(base) ? base.slice(0, -1) : base;
}

const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}\p{M}+#.'\u2019&/-]*[+#]*/gu;

function wordsOf(text: string): string[] {
  return [...text.matchAll(TOKEN)].flatMap(([match]) => {
    const word = match.replace(/[.'\u2019&/-]+$/, "");
    // "CI/CD" and "full-stack" are known whole and by their parts.
    const parts = word.split(/[/&-]/).filter((part) => part !== "");
    return parts.length > 1 ? [word, ...parts] : [word];
  });
}

export function vocabulary(texts: readonly string[]): ReadonlySet<string> {
  const known = new Set<string>();
  for (const text of texts) {
    for (const word of wordsOf(text)) known.add(stem(word));
  }
  return known;
}

function isKnown(word: string, known: ReadonlySet<string>): boolean {
  if (COMMON.has(plain(word)) || known.has(stem(word))) return true;
  const parts = word.split(/[/&-]/).filter((part) => part !== "");
  return (
    parts.length > 1 && parts.every((part) => COMMON.has(plain(part)) || known.has(stem(part)))
  );
}

/** A word whose own spelling makes it a name or a figure: "AWS", "PyTorch", "C++", "40%". */
function isDistinct(word: string): boolean {
  return /\p{N}/u.test(word) || /\p{L}.*\p{Lu}/u.test(word) || /[+#]$/.test(word);
}

/** The verb or adverb that opens a line ("Designed, built and ran"), which names nothing. */
const OPENER = /(?:ed|ing|ly)$/;
/** A list goes on, a detail follows, or the line ends: the first word stands by itself. */
const STANDS_ALONE = /^\s*(?:[,(|/]|$)/;
const LETTER_DATE = /^\p{L}+\.? \d{1,2},? \d{4}$/u;

/** The names in one sentence that `known` does not hold; neighbours are one name. */
function unknownNames(sentence: string, heading: boolean, known: ReadonlySet<string>): string[] {
  const names: { text: string; end: number }[] = [];
  let first = true;
  for (const match of sentence.matchAll(TOKEN)) {
    const word = match[0].replace(/[.'\u2019&/-]+$/, "");
    const end = match.index + word.length;
    const rest = sentence.slice(end);
    // A sentence's first word is capitalized whatever it is, so it counts only on its own.
    const opens = first && !heading;
    first = false;
    // "Tools: ..." names a group, not a tool.
    if (rest.startsWith(":") || isKnown(word, known)) continue;
    const capital = /^\p{Lu}/u.test(word);
    const named = opens ? capital && STANDS_ALONE.test(rest) && !OPENER.test(word) : capital;
    if (!isDistinct(word) && !named) continue;
    const previous = names.at(-1);
    if (previous !== undefined && sentence.slice(previous.end, match.index) === " ") {
      previous.text += ` ${word}`;
      previous.end = end;
    } else {
      names.push({ text: word, end });
    }
  }
  return names.map(({ text }) => text);
}

function flagsIn(
  part: ApplierClaimFlag["part"],
  source: string,
  format: ApplierFormat,
  known: ReadonlySet<string>,
  posting: ReadonlySet<string>,
): ApplierClaimFlag[] {
  const flags = new Map<string, ApplierClaimFlag>();
  for (const raw of readable(source, format).split("\n")) {
    const heading = /^\s*#{1,6}\s/.test(raw);
    const line = raw
      .replace(/^\s*(?:#{1,6}|>|[-*+\u2022]|\d{1,2}\.)\s+/, "")
      .replace(/[*_`]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (LETTER_DATE.test(line)) continue;
    for (const sentence of line.split(/(?<=[.!?])\s+(?=\p{Lu})/u)) {
      for (const name of unknownNames(sentence, heading, known)) {
        const key = plain(name);
        if (flags.has(key)) continue;
        flags.set(key, {
          part,
          name,
          line:
            sentence.length > LINE_CHARS ? `${sentence.slice(0, LINE_CHARS).trim()}…` : sentence,
          in_posting: wordsOf(name).every((word) => posting.has(stem(word))),
        });
      }
    }
  }
  return [...flags.values()];
}

/**
 * The claims to check of one version. `known` is the vocabulary of the profile and of the
 * role's own company and title, which a letter has to name.
 */
export function flagClaims(
  version: { resume: string; cover_letter: string; format: ApplierFormat },
  known: ReadonlySet<string>,
  posting: ReadonlySet<string>,
): ApplierClaimFlag[] {
  return (["resume", "cover_letter"] as const)
    .flatMap((part) => flagsIn(part, version[part], version.format, known, posting))
    .slice(0, FLAG_LIMIT);
}
