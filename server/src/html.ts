/**
 * A tiny HTML template for server-rendered pages. Every value interpolated
 * into `markup\`...\`` is HTML-escaped, unless it is itself the result of
 * `markup` (already safe markup). There is no other way to insert raw text, so
 * a value cannot become markup by accident. Nothing is ever rendered as
 * Markdown.
 *
 * (The tag is not called `html` because Prettier reformats templates with
 * that tag as HTML, which would change the text of the page's style and so
 * its CSP hash.)
 */

const SAFE = Symbol("safe html");

export interface SafeHtml {
  readonly [SAFE]: true;
  readonly text: string;
}

function isSafe(value: unknown): value is SafeHtml {
  return typeof value === "object" && value !== null && (value as SafeHtml)[SAFE] === true;
}

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for use in element content and in quoted attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

function render(value: unknown): string {
  if (isSafe(value)) {
    return value.text;
  }
  if (Array.isArray(value)) {
    return value.map(render).join("");
  }
  if (value === undefined || value === null || value === false) {
    return "";
  }
  return escapeHtml(String(value));
}

/** Tagged template: the literal parts are markup, every interpolation is escaped. */
export function markup(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let text = strings[0] ?? "";
  for (let index = 0; index < values.length; index += 1) {
    text += render(values[index]) + (strings[index + 1] ?? "");
  }
  return { [SAFE]: true, text };
}
