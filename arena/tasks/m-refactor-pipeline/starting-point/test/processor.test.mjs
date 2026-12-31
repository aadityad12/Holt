import assert from "node:assert/strict";
import test from "node:test";
import { processDocument } from "../src/processor.mjs";

test("renders frontmatter, templates, markdown, links, and toc", () => {
  const doc = [
    "---",
    "title: Guide",
    "draft: false",
    "tags: [docs, intro]",
    "---",
    "<!-- internal note -->",
    "# {{ title | upper }}",
    "",
    "Read the [getting started](start.html) page by {{ author | default:Team }}.",
    "",
    "## Details",
    "- **Fast** and *clean*",
    "- Uses `node:test`",
  ].join("\n");

  const res = processDocument(doc, { baseUrl: "https://docs.example.com/", toc: true });
  assert.deepEqual(res.meta, { title: "Guide", draft: false, tags: ["docs", "intro"] });
  assert.ok(!res.html.includes("internal note"));
  assert.match(res.html, /<h1 id="guide">GUIDE<\/h1>/);
  assert.match(res.html, /href="https:\/\/docs\.example\.com\/start\.html"/);
  assert.match(res.html, /by Team\./);
  assert.match(res.html, /<strong>Fast<\/strong> and <em>clean<\/em>/);
  assert.match(res.html, /<code>node:test<\/code>/);
  assert.deepEqual(res.toc, [
    { level: 1, id: "guide", text: "GUIDE" },
    { level: 2, id: "details", text: "Details" },
  ]);
});
