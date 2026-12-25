import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderPairPage } from "../src/auth/pair-routes.js";
import { escapeHtml } from "../src/html.js";
import { DARK_TOKENS, LIGHT_TOKENS, PAGE_BASE_STYLE } from "../src/page-style.js";

const css = readFileSync(
  new URL("../../web/src/styles/tokens.css", import.meta.url),
  "utf8",
).replace(/\/\*.*?\*\//gs, "");

/** The declarations of the first block of tokens.css that opens with `selector`. */
function appTokens(selector: string): string[] {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThan(-1);
  const block = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return [...block.matchAll(/([\w-]+):\s*([^;]+);/g)].map((match) => `${match[1]}:${match[2]}`);
}

const declarations = (text: string): string[] => text.split(";").filter((part) => part !== "");

describe("the style of the server's own pages", () => {
  it.each([
    ["light", LIGHT_TOKENS, ":root"],
    ["dark, by the system", DARK_TOKENS, ':root:not([data-theme="light"])'],
    ["dark, chosen in Holt", DARK_TOKENS, ':root[data-theme="dark"]'],
  ])("has the values of tokens.css: %s", (_name, copy, selector) => {
    const app = appTokens(selector);
    expect(declarations(copy).filter((token) => !app.includes(token))).toEqual([]);
  });

  it("gives every colour of the light theme a dark value, and defines all it uses", () => {
    const names = (text: string): string[] =>
      declarations(text)
        .filter((token) => token.includes(":#"))
        .map((token) => token.split(":")[0] ?? "");
    expect(names(DARK_TOKENS)).toEqual(names(LIGHT_TOKENS));
    const used = [...renderPairPage().matchAll(/var\((--[\w-]+)\)/g)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !LIGHT_TOKENS.includes(`${name}:`))).toEqual([]);
  });

  it("is the same text escaped or not, and asks for nothing", () => {
    const pair = /<style>([^<]*)<\/style>/.exec(renderPairPage())?.[1] ?? "";
    expect(pair.startsWith(PAGE_BASE_STYLE)).toBe(true);
    // An escaped character would show as an entity.
    expect(pair).not.toContain("&");
    expect(escapeHtml(pair)).toBe(pair);
    expect(pair).not.toMatch(/url\(|@import/);
  });
});
