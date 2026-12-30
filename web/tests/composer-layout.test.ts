import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles/chat.css", import.meta.url), "utf8");

/** What is inside the blocks of this media query. */
function media(query: string): string {
  const blocks = css.split(`@media ${query} {\n`).slice(1);
  expect(blocks.length, query).toBeGreaterThan(0);
  return blocks.map((block) => block.slice(0, block.indexOf("\n}"))).join("\n");
}

describe("the composer's controls by width", () => {
  it("gives the model and effort a line of their own on a new chat under 800px", () => {
    expect(media("(max-width: 799px)")).toMatch(
      /\.new-chat-composer \.model-picker \{\s*order: -1;\s*flex: 1 0 100%;/,
    );
  });

  it("does the same in a chat beside the rail, but leaves a phone's layout alone", () => {
    expect(media("(min-width: 641px) and (max-width: 799px)")).toMatch(
      /\.chat-composer \.model-picker \{\s*order: -1;\s*flex: 1 0 100%;/,
    );
  });

  it("keeps controls 44px where they are narrow or touched", () => {
    const touch = media("(max-width: 799px), (pointer: coarse)");
    expect(touch).toMatch(/\.model-picker-trigger \{\s*min-width: 2\.75rem;\s*height: 2\.75rem;/);
    expect(touch).toMatch(/\.new-chat-send \{\s*min-height: 2\.75rem;/);
  });

  it("keeps the edge and fill of Full access", () => {
    expect(media("(min-width: 641px)")).toMatch(
      /data-level="full"\] \.model-picker-trigger \{\s*border-color: var\(--full\);\s*background: var\(--full-bg\);/,
    );
  });
});
