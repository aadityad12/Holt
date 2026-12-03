import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(WEB_DIR, "..");
const ESLINT_BIN = resolve(REPO_ROOT, "node_modules", ".bin", "eslint");

function runEslintOnText(
  source: string,
  filename = "__eslint_fixture__.tsx",
): { ok: boolean; output: string } {
  const fixturePath = resolve(WEB_DIR, "src", filename);
  try {
    const stdout = execFileSync(ESLINT_BIN, ["--stdin", "--stdin-filename", fixturePath], {
      cwd: REPO_ROOT,
      input: source,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { ok: true, output: stdout };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

describe("ESLint security rules for web/src", () => {
  it("fails with no-restricted-syntax on JSX dangerouslySetInnerHTML and quoted prop keys", () => {
    const jsxResult = runEslintOnText(
      `export function Bad({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}
`,
    );
    expect(jsxResult.ok).toBe(false);
    expect(jsxResult.output).toContain("no-restricted-syntax");
    expect(jsxResult.output).toContain("dangerouslySetInnerHTML");

    const quotedPropResult = runEslintOnText(
      `import { createElement } from "react";
export function Bad({ html }: { html: string }) {
  return createElement("div", { "dangerouslySetInnerHTML": { __html: html } });
}
`,
    );
    expect(quotedPropResult.ok).toBe(false);
    expect(quotedPropResult.output).toContain("no-restricted-syntax");
    expect(quotedPropResult.output).toContain("dangerouslySetInnerHTML");
  }, 15_000);

  it("fails on direct, template-literal, const-aliased, and .js sink usage", () => {
    const directResult = runEslintOnText(
      `export function setHtml(el: HTMLElement, html: string): void {
  el.innerHTML = html;
}
`,
    );
    expect(directResult.ok).toBe(false);
    expect(directResult.output).toContain("no-restricted-syntax");

    const templateResult = runEslintOnText(
      `export function setHtml(el: HTMLElement, html: string): void {
  (el as unknown as Record<string, string>)[\`innerHTML\`] = html;
}
`,
    );
    expect(templateResult.ok).toBe(false);
    expect(templateResult.output).toContain("no-restricted-syntax");

    const aliasResult = runEslintOnText(
      `export function setHtml(el: HTMLElement, html: string): void {
  const k = "innerHTML";
  (el as unknown as Record<string, string>)[k] = html;
}
`,
    );
    expect(aliasResult.ok).toBe(false);
    expect(aliasResult.output).toContain("no-restricted-syntax");

    const jsResult = runEslintOnText(
      `export function setHtml(el, html) {
  el.innerHTML = html;
}
`,
      "__eslint_fixture__.js",
    );
    expect(jsResult.ok).toBe(false);
    expect(jsResult.output).toContain("no-restricted-syntax");
  }, 15_000);

  it("bans outerHTML, insertAdjacentHTML, document.write, createContextualFragment, and setHTMLUnsafe", () => {
    for (const [label, code, ruleId] of [
      [
        "outerHTML",
        `export function f(el: Element, s: string) { el.outerHTML = s; }`,
        "no-restricted-syntax",
      ],
      [
        "insertAdjacentHTML",
        `export function f(el: Element, s: string) { el.insertAdjacentHTML("beforeend", s); }`,
        "no-restricted-syntax",
      ],
      [
        "document.write",
        `export function f(s: string) { document.write(s); }`,
        "holt/no-document-write",
      ],
      [
        "document.writeln",
        `export function f(s: string) { document.writeln(s); }`,
        "holt/no-document-write",
      ],
      [
        "aliased document.write",
        `export function f(s: string) { const d = document; d.write(s); }`,
        "holt/no-document-write",
      ],
      [
        "computed document[w]",
        `export function f(s: string) { const w = "write"; (document as unknown as Record<string, (x: string) => void>)[w](s); }`,
        "holt/no-document-write",
      ],
      [
        "destructured document.write",
        `export function f(s: string) { const { write } = document; write(s); }`,
        "holt/no-document-write",
      ],
      [
        "destructured window.document.writeln",
        `export function f(s: string) { const { writeln } = window.document; writeln(s); }`,
        "holt/no-document-write",
      ],
      [
        "Document.prototype.write",
        `export function f(s: string) { Document.prototype.write.call(document, s); }`,
        "holt/no-document-write",
      ],
      [
        "createContextualFragment",
        `export function f(r: Range, s: string) { return r.createContextualFragment(s); }`,
        "no-restricted-syntax",
      ],
      [
        "setHTMLUnsafe",
        `export function f(el: Element & { setHTMLUnsafe: (s: string) => void }, s: string) { el.setHTMLUnsafe(s); }`,
        "no-restricted-syntax",
      ],
    ] as const) {
      const result = runEslintOnText(code);
      expect(result.ok, label).toBe(false);
      expect(result.output, label).toContain(ruleId);
    }
  }, 20_000);

  it("passes on safe JSX and ordinary write methods or strings in web/src", () => {
    const result = runEslintOnText(
      `export function Good({ text, logger }: { text: string; logger: { write: (m: string) => void } }) {
  const mode = "write";
  logger.write(\`\${mode}:\${text}\`);
  return <div>{text}</div>;
}
`,
    );
    expect(result.ok).toBe(true);
  });
});
