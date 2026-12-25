import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");

type Tokens = Record<string, string>;

/** The hex colours and the mixes of the rule that starts with `start`. */
function rule(start: string): Tokens {
  const from = css.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  const body = css.slice(from, css.indexOf("}", from));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+): (#[0-9a-f]{6}|var\(--pool\)|color-mix\([^;]+\));/g)].map(
      ([, name, value]) => [name!, value!],
    ),
  );
}

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

function resolve(tokens: Tokens, name: string): number[] {
  const value = tokens[name];
  if (value === undefined) throw new Error(`no --${name}`);
  if (value === "var(--pool)") return resolve(tokens, "pool");
  const mix = /var\(--pool\), #ffffff (\d+)%/.exec(value);
  if (mix === null) return channels(value);
  const part = Number(mix[1]) / 100;
  return resolve(tokens, "pool").map((channel) => channel * (1 - part) + 255 * part);
}

function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(tokens: Tokens, text: string, ground: string): number {
  const [low, high] = [resolve(tokens, text), resolve(tokens, ground)]
    .map(luminance)
    .sort((a, b) => a - b);
  return (high! + 0.05) / (low! + 0.05);
}

const light = rule(":root {");
const dark = rule(':root[data-theme="dark"] {');
const water = rule(".chat-composer-box {");
const THEMES: [string, Tokens][] = [
  ["light", light],
  ["dark", dark],
  ["the composer in light", { ...light, ...water }],
  ["the composer in dark", { ...dark, ...water }],
];

describe("colour tokens", () => {
  it("has the same dark colours for the system's choice as for the owner's", () => {
    expect(rule(':root:not([data-theme="light"]) {')).toEqual(dark);
  });

  it.each(THEMES)("keeps WCAG AA for text in %s", (theme, tokens) => {
    const composer = theme.startsWith("the composer");
    const grounds = composer ? ["surface", "surface-alt"] : ["surface", "surface-alt", "bg"];
    const pairs = [
      ...["ink", "muted", "accent"].flatMap((text) => grounds.map((ground) => [text, ground])),
      ...["amber", "red"].flatMap((text) => [
        [text, "surface"],
        [text, `${text}-bg`],
      ]),
      ["full", "full-bg"],
      ["full", "surface"],
      ["on-accent", "accent"],
      ["accent", "accent-bg"],
      ["ink", "accent-bg"],
      ["ink", "amber-bg"],
      ...(composer
        ? []
        : [
            ["amber", "bg"],
            ["green", "surface"],
            ["green", "green-bg"],
          ]),
    ];
    const short = pairs
      .map(([text, ground]) => [`${text} on ${ground}`, contrast(tokens, text!, ground!)] as const)
      .filter(([, ratio]) => ratio < 4.5);
    expect(short).toEqual([]);
  });
});
