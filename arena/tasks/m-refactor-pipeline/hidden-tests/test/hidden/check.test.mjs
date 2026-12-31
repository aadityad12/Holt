import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SRC = join(ROOT, "src");
const CLI_PATH = join(SRC, "cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

const cache = new Map();
function loadSrc(name) {
  if (!cache.has(name)) {
    cache.set(name, import(pathToFileURL(join(SRC, name)).href));
  }
  return cache.get(name);
}

function listImports(filePath) {
  const text = readFileSync(filePath, "utf8");
  const specs = [];
  const re =
    /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    specs.push(m[1] ?? m[2]);
  }
  return specs;
}

test("src/frontmatter.mjs parses scalars, inline arrays, CRLF, and missing frontmatter", async () => {
  const { parseFrontmatter } = await loadSrc("frontmatter.mjs");
  const doc = [
    "---",
    "title: 'Hello World'",
    "count: 42",
    "ratio: 1.5",
    "draft: true",
    "tags: [a, b, 3]",
    "---",
    "# Body",
  ].join("\r\n");

  const parsed = parseFrontmatter(doc);
  assert.deepEqual(parsed.meta, {
    title: "Hello World",
    count: 42,
    ratio: 1.5,
    draft: true,
    tags: ["a", "b", 3],
  });
  assert.equal(parsed.body, "# Body");

  assert.deepEqual(parseFrontmatter("# Plain markdown"), {
    meta: {},
    body: "# Plain markdown",
  });
  assert.deepEqual(parseFrontmatter("---\nunclosed: true\n"), {
    meta: {},
    body: "---\nunclosed: true\n",
  });
});

test("src/template.mjs resolves dot paths and chains pipe filters", async () => {
  const { renderTemplate } = await loadSrc("template.mjs");
  const out = renderTemplate(
    "Hi {{ user.name | trim | upper }} ({{ user.role | lower }}), team={{ team | default:Core | upper }}",
    { user: { name: "  ada  ", role: "Admin" } },
  );
  assert.equal(out, "Hi ADA (admin), team=CORE");
});

test("src/template.mjs enforces strict mode and custom fallback for missing keys", async () => {
  const { renderTemplate } = await loadSrc("template.mjs");
  assert.equal(renderTemplate("A={{ missing }}", {}), "A=");
  assert.equal(renderTemplate("A={{ missing }}", {}, { fallback: "N/A" }), "A=N/A");
  assert.equal(renderTemplate("A={{ missing | default:ok }}", {}, { strict: true }), "A=ok");
  assert.throws(() => renderTemplate("A={{ missing }}", {}, { strict: true }), ReferenceError);
});

test("src/markdown.mjs renders headings, fenced code, lists, blockquotes, comments, and paragraphs", async () => {
  const { renderMarkdown } = await loadSrc("markdown.mjs");
  const md = [
    "<!-- keep me -->",
    "# Title",
    "",
    "> quoted line",
    "",
    "- one",
    "- two",
    "",
    "1. first",
    "2. second",
    "",
    "```js",
    "const x = a < b && c > d;",
    "```",
  ].join("\n");

  const html = renderMarkdown(md);
  assert.ok(html.includes("<!-- keep me -->"));
  assert.ok(html.includes("<h1>Title</h1>"));
  assert.ok(html.includes("<blockquote><p>quoted line</p></blockquote>"));
  assert.ok(html.includes("<ul><li>one</li><li>two</li></ul>"));
  assert.ok(html.includes("<ol><li>first</li><li>second</li></ol>"));
  assert.ok(
    html.includes(
      '<pre><code class="language-js">const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
    ),
  );
});

test("src/markdown.mjs escapes unsafe HTML and renders inline code, bold, italic, and links", async () => {
  const { renderMarkdown } = await loadSrc("markdown.mjs");
  const html = renderMarkdown("Use `a < b` with **bold**, *italic*, <script> & [docs](guide.html)");
  assert.equal(
    html,
    '<p>Use <code>a &lt; b</code> with <strong>bold</strong>, <em>italic</em>, &lt;script&gt; &amp; <a href="guide.html">docs</a></p>',
  );
});

test("src/transforms.mjs builtinTransforms stripComments and rewriteLinks work accurately", async () => {
  const { builtinTransforms } = await loadSrc("transforms.mjs");
  const stripped = builtinTransforms.stripComments({
    meta: {},
    markdown: "",
    html: "<!-- secret -->\n<p>Visible</p>",
    toc: [],
  });
  assert.equal(stripped.html, "<p>Visible</p>");

  const rewritten = builtinTransforms.rewriteLinks(
    {
      meta: {},
      markdown: "",
      html: '<a href="intro.html">A</a> <a href="./sub/b.html">B</a> <a href="https://ext.test">C</a> <a href="#top">D</a> <a href="/abs">E</a>',
      toc: [],
    },
    { baseUrl: "https://site.test/docs/" },
  );
  assert.ok(rewritten.html.includes('href="https://site.test/docs/intro.html"'));
  assert.ok(rewritten.html.includes('href="https://site.test/docs/sub/b.html"'));
  assert.ok(rewritten.html.includes('href="https://ext.test"'));
  assert.ok(rewritten.html.includes('href="#top"'));
  assert.ok(rewritten.html.includes('href="/abs"'));
});

test("src/transforms.mjs addHeadingIds deduplicates slugs and tableOfContents extracts headings", async () => {
  const { builtinTransforms } = await loadSrc("transforms.mjs");
  const withIds = builtinTransforms.addHeadingIds({
    meta: {},
    markdown: "",
    html: "<h1>Intro</h1>\n<h2>Setup</h2>\n<h2>Setup</h2>\n<h3><code>API</code> Call</h3>",
    toc: [],
  });
  assert.ok(withIds.html.includes('<h1 id="intro">Intro</h1>'));
  assert.ok(withIds.html.includes('<h2 id="setup">Setup</h2>'));
  assert.ok(withIds.html.includes('<h2 id="setup-2">Setup</h2>'));
  assert.ok(withIds.html.includes('<h3 id="api-call"><code>API</code> Call</h3>'));

  const withToc = builtinTransforms.tableOfContents(withIds);
  assert.deepEqual(withToc.toc, [
    { level: 1, id: "intro", text: "Intro" },
    { level: 2, id: "setup", text: "Setup" },
    { level: 2, id: "setup-2", text: "Setup" },
    { level: 3, id: "api-call", text: "API Call" },
  ]);
});

test("src/transforms.mjs applyTransforms runs transforms sequentially with context", async () => {
  const { applyTransforms } = await loadSrc("transforms.mjs");
  const doc = { meta: {}, markdown: "", html: "start", toc: [] };
  const out = applyTransforms(
    doc,
    [
      (d, ctx) => ({ ...d, html: `${d.html}:${ctx.tag}` }),
      (d) => ({ ...d, html: `${d.html}:end` }),
    ],
    { tag: "mid" },
  );
  assert.equal(out.html, "start:mid:end");
});

test("src/pipeline.mjs createPipeline runs stages with variable precedence and per-call overrides", async () => {
  const { createPipeline } = await loadSrc("pipeline.mjs");
  const pipe = createPipeline({
    vars: { env: "prod", title: "Base" },
    baseUrl: "https://base.test",
    toc: false,
  });

  const raw = "---\ntitle: FromMeta\n---\n# {{ title }} ({{ env }})\n[link](page.html)\n";
  const r1 = pipe.process(raw);
  assert.match(r1.html, /<h1 id="frommeta-prod">FromMeta \(prod\)<\/h1>/);
  assert.match(r1.html, /href="https:\/\/base\.test\/page\.html"/);
  assert.deepEqual(r1.toc, []);

  // Per-call overrides do not mutate pipeline defaults
  const r2 = pipe.process(raw, {
    vars: { title: "Override" },
    toc: true,
    baseUrl: "https://alt.test",
  });
  assert.match(r2.html, /<h1 id="override-prod">Override \(prod\)<\/h1>/);
  assert.match(r2.html, /href="https:\/\/alt\.test\/page\.html"/);
  assert.equal(r2.toc.length, 1);

  const r3 = pipe.process(raw);
  assert.match(r3.html, /href="https:\/\/base\.test\/page\.html"/);
  assert.deepEqual(r3.toc, []);
});

test("src/pipeline.mjs supports custom transforms via use() and rejects non-functions", async () => {
  const { createPipeline } = await loadSrc("pipeline.mjs");
  const pipe = createPipeline();
  assert.throws(() => pipe.use("not-a-fn"), TypeError);

  const chained = pipe
    .use((doc) => ({ ...doc, html: `${doc.html}\n<footer>A</footer>` }))
    .use((doc) => ({ ...doc, html: `${doc.html}\n<footer>B</footer>` }));
  assert.equal(chained, pipe);

  const out = pipe.process("Hello");
  assert.equal(out.html, "<p>Hello</p>\n<footer>A</footer>\n<footer>B</footer>");
});

test("src/pipeline.mjs isolates stats and custom transforms across separate instances", async () => {
  const { createPipeline } = await loadSrc("pipeline.mjs");
  const p1 = createPipeline().use((doc) => ({ ...doc, html: `${doc.html}<!--p1-->` }));
  const p2 = createPipeline();

  p1.process("Hello");
  p1.process("World!");
  assert.deepEqual(p1.getStats(), { processed: 2, totalChars: 11 });
  assert.deepEqual(p2.getStats(), { processed: 0, totalChars: 0 });

  const out2 = p2.process("Clean");
  assert.ok(!out2.html.includes("<!--p1-->"));
  assert.deepEqual(p2.getStats(), { processed: 1, totalChars: 5 });

  p1.resetStats();
  assert.deepEqual(p1.getStats(), { processed: 0, totalChars: 0 });
  assert.deepEqual(p2.getStats(), { processed: 1, totalChars: 5 });
});

test("structural: stage modules exist and follow acyclic dependency direction", () => {
  const leafModules = ["frontmatter.mjs", "template.mjs", "markdown.mjs", "transforms.mjs"];
  for (const name of [...leafModules, "pipeline.mjs"]) {
    const p = join(SRC, name);
    assert.ok(existsSync(p), `expected src/${name} to exist`);
  }
  for (const name of leafModules) {
    const imports = listImports(join(SRC, name));
    for (const spec of imports) {
      assert.ok(
        !spec.includes("pipeline") && !spec.includes("processor"),
        `src/${name} must not depend on pipeline or processor (found ${spec})`,
      );
    }
  }
  const pipeImports = listImports(join(SRC, "pipeline.mjs"));
  for (const spec of pipeImports) {
    assert.ok(
      !spec.includes("processor"),
      `src/pipeline.mjs must not depend on processor (found ${spec})`,
    );
  }
});

test("structural: src/processor.mjs is a concise wrapper (<= 80 non-empty lines) delegating to pipeline", () => {
  const procPath = join(SRC, "processor.mjs");
  const content = readFileSync(procPath, "utf8");
  const nonEmptyLines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//"));
  assert.ok(
    nonEmptyLines.length <= 80,
    `src/processor.mjs has ${nonEmptyLines.length} non-empty lines (max 80)`,
  );
  const imports = listImports(procPath);
  assert.ok(
    imports.some((spec) => spec.includes("pipeline")),
    "src/processor.mjs must import from ./pipeline.mjs",
  );
});

test("backwards compatibility: processDocument has no cross-call cache leaks when options vary", async () => {
  const { processDocument } = await loadSrc("processor.mjs");
  const raw = "# Heading\n\nSee [guide](guide.html).\n";
  const a = processDocument(raw, { useCache: true, baseUrl: "https://one.test", toc: false });
  const b = processDocument(raw, { useCache: true, baseUrl: "https://two.test", toc: true });

  assert.match(a.html, /href="https:\/\/one\.test\/guide\.html"/);
  assert.deepEqual(a.toc, []);
  assert.match(b.html, /href="https:\/\/two\.test\/guide\.html"/);
  assert.deepEqual(b.toc, [{ level: 1, id: "heading", text: "Heading" }]);
});

test("CLI and visible tests continue to work", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const vis = spawnSync(process.execPath, ["--test", join(ROOT, "test/processor.test.mjs")], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(vis.status, 0, `${vis.stdout}\n${vis.stderr}`);

  const cli = spawnSync(
    process.execPath,
    [CLI_PATH, "-", "--base-url", "https://docs.test", "--toc", "--var", "name=Ada"],
    { input: "# Hello {{ name }}\n\n[next](p2.html)\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.match(parsed.html, /<h1 id="hello-ada">Hello Ada<\/h1>/);
  assert.match(parsed.html, /href="https:\/\/docs\.test\/p2\.html"/);
  assert.equal(parsed.toc.length, 1);
});
