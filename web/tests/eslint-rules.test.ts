import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(WEB_DIR, "..");
const ESLINT_BIN = resolve(REPO_ROOT, "node_modules", ".bin", "eslint");
const FIXTURE_PATH = resolve(WEB_DIR, "src", "__eslint_fixture__.tsx");

function runEslintOnText(source: string): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(ESLINT_BIN, ["--stdin", "--stdin-filename", FIXTURE_PATH], {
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
  it("fails on dangerouslySetInnerHTML in web/src", () => {
    const result = runEslintOnText(
      `export function Bad({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}
`,
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain("dangerouslySetInnerHTML");
  });

  it("fails on innerHTML in web/src", () => {
    const result = runEslintOnText(
      `export function setHtml(el: HTMLElement, html: string): void {
  el.innerHTML = html;
}
`,
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain("innerHTML");
  });

  it("passes on safe JSX in web/src", () => {
    const result = runEslintOnText(
      `export function Good({ text }: { text: string }) {
  return <div>{text}</div>;
}
`,
    );
    expect(result.ok).toBe(true);
  });
});
