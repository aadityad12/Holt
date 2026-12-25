/**
 * The words of a web page. The page is untrusted: it is read as characters in one pass, nothing
 * in it is run, loaded or followed, and the result is only ever shown as plain text.
 */

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  euro: "€",
  pound: "£",
  eacute: "é",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  szlig: "ß",
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return ENTITIES[name] ?? whole;
      const code = decimal === undefined ? parseInt(hex ?? "", 16) : Number(decimal);
      const isCharacter = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return isCharacter ? String.fromCodePoint(code) : "";
    },
  );
}

/** What surrounds the words of a page, or draws something. */
const LEFT_OUT =
  /^(?:nav|footer|aside|noscript|template|svg|math|select|button|dialog|iframe|object|canvas|video|audio)$/;
const PARAGRAPH = /^(?:p|h[1-6]|ul|ol|dl|table|section|article|blockquote|pre|hr|header|main)$/;
const LINE = /^(?:br|div|tr|dt|dd|figcaption|address|form|fieldset|label)$/;

export interface HtmlPage {
  title: string;
  /** The words of `<main>` when the page has one, and of the whole page otherwise. */
  text: string;
  /** The page's `application/ld+json` blocks, as they are. */
  data: string[];
}

/** The end of the tag that starts at `from`, or -1. A `>` inside quotes does not end it. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let at = from; at < html.length; at += 1) {
    const char = html[at]!;
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === ">") return at;
    // A quote only opens a value after "=": an apostrophe elsewhere is a stray one.
    else if ((char === '"' || char === "'") && /=\s*$/.test(html.slice(at - 3, at))) quote = char;
  }
  return -1;
}

export function readHtml(html: string): HtmlPage {
  let out = "";
  let title = "";
  const data: string[] = [];
  let main: { start: number; end?: number } | undefined;
  /** The element whose content is left out, and how many of its kind are open. */
  let skipping: { name: string; depth: number } | undefined;

  for (let at = 0; at < html.length;) {
    const start = html.indexOf("<", at);
    const text = html.slice(at, start < 0 ? undefined : start);
    if (skipping === undefined) out += decodeEntities(text).replace(/\s+/g, " ");
    if (start < 0) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const tag = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(html.slice(start, start + 40));
    if (tag === null) {
      // A plain "<" is text; "<!doctype>" and "<?xml?>" are not.
      const isMarkup = /[!?/]/.test(html[start + 1] ?? "");
      const end = isMarkup ? html.indexOf(">", start) : start;
      if (end < 0) break;
      if (!isMarkup && skipping === undefined) out += "<";
      at = end + 1;
      continue;
    }
    const name = (tag[2] ?? "").toLowerCase();
    const isEnd = tag[1] === "/";
    const end = tagEnd(html, start + tag[0].length);
    if (end < 0) break;
    at = end + 1;
    if (!isEnd && /^(?:script|style|title|textarea)$/.test(name)) {
      const close = new RegExp(`</${name}[\\s/>]`, "gi");
      close.lastIndex = at;
      const found = close.exec(html);
      if (found === null) break;
      const content = html.slice(at, found.index);
      if (name === "title" && title === "") title = decodeEntities(content);
      if (name === "script" && /application\/ld\+json/i.test(html.slice(start, end))) {
        data.push(content);
      }
      const closed = html.indexOf(">", found.index);
      if (closed < 0) break;
      at = closed + 1;
      continue;
    }
    if (skipping !== undefined) {
      if (name === skipping.name && html[end - 1] !== "/") {
        skipping.depth += isEnd ? -1 : 1;
        if (skipping.depth === 0) skipping = undefined;
      }
      continue;
    }
    if (!isEnd && LEFT_OUT.test(name) && html[end - 1] !== "/") {
      skipping = { name, depth: 1 };
      continue;
    }
    if (name === "main") {
      if (!isEnd) main ??= { start: out.length };
      else if (main !== undefined) main.end ??= out.length;
    }
    if (name === "li") out += isEnd ? "" : "\n- ";
    else if (PARAGRAPH.test(name)) out += "\n\n";
    else if (LINE.test(name)) out += "\n";
    else if (name === "td" || name === "th") out += " ";
  }
  const inMain = main === undefined ? "" : tidy(out.slice(main.start, main.end));
  return { title: tidy(title), text: inMain === "" ? tidy(out) : inMain, data };
}

/** Plain lines: no control or direction marks, single spaces, and at most one empty line. */
export function tidy(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      .replace(/[^\S\n]+/g, " ")
      .replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, (char) =>
        char === "\n" ? char : "",
      )
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      // A list item whose words are in a paragraph of their own, and one without words.
      .replace(/^-\n+(?=[^-\n])/gm, "- ")
      .replace(/^-$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** The words of a piece of HTML in a job board's answer, which some send escaped. */
export function fragmentText(html: string): string {
  return readHtml(/<[a-z]/i.test(html) ? html : decodeEntities(html)).text;
}
