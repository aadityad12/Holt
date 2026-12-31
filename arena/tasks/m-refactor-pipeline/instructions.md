# Modular Document Pipeline Refactor

This repository contains a working document processor in `src/processor.mjs` and a CLI in `src/cli.mjs` (Node 22 ESM, built-ins only). Currently all frontmatter parsing, template rendering, Markdown-to-HTML conversion, HTML transforms, and global stats/caching are fused into a single file (`src/processor.mjs`).

Refactor the codebase into clean, composable stage modules while preserving backwards compatibility for `processDocument` and the CLI.

## Target Architecture

Create five standalone modules under `src/`:

### 1. `src/frontmatter.mjs`

Export `parseFrontmatter(raw)`:

- Returns `{ meta, body }`.
- Frontmatter is delimited by `---` on the first line and a closing `---` on its own line (supporting `\n` and `\r\n`).
- Supports scalar values: booleans (`true` / `false`), finite numbers, single- or double-quoted strings, plain strings, and inline arrays `[a, b, c]`.
- If the document does not start with `---` or has no closing `---`, returns `{ meta: {}, body: raw }`.

### 2. `src/template.mjs`

Export `renderTemplate(text, vars = {}, options = {})`:

- Replaces `{{ expr }}` placeholders using dot-separated key paths (e.g. `{{ author.name }}`) resolved against `vars`.
- Supports pipe filters chained left-to-right:
  - `upper` (uppercase string)
  - `lower` (lowercase string)
  - `trim` (trim surrounding whitespace)
  - `default:<value>` (use `<value>` when the current value is `undefined`, `null`, or `""`)
- If a key path resolves to `undefined` or `null` and no `default:` filter provides a value:
  - When `options.strict === true`, throw `ReferenceError`.
  - Otherwise substitute `options.fallback ?? ""`.

### 3. `src/markdown.mjs`

Export `renderMarkdown(text)`:

- Converts Markdown to HTML with the same syntax currently handled by `src/processor.mjs`:
  - Escapes `&`, `<`, `>` in text and code blocks.
  - Fenced code blocks (` ```lang ... ``` `) -> `<pre><code class="language-lang">...</code></pre>` (or `<pre><code>...</code></pre>` without language).
  - Headings `#`..`######` -> `<h1>`..`<h6>`.
  - Unordered lists (`- ` or `* `) -> `<ul><li>...</li></ul>` and ordered lists (`1. `) -> `<ol><li>...</li></ol>`.
  - Blockquotes (`> `) -> `<blockquote><p>...</p></blockquote>`.
  - Paragraphs -> `<p>...</p>`.
  - Inline formatting: `` `code` ``, `**bold**`, `*italic*`, and `[label](href)`.
  - Preserves standalone HTML comment lines (`<!-- ... -->`) in output so downstream transforms can strip or inspect them.

### 4. `src/transforms.mjs`

Export:

- `builtinTransforms`: object with four transform functions `(doc, context) => doc` operating on `doc = { meta, markdown, html, toc }`:
  - `stripComments(doc)`: removes `<!-- ... -->` comments from `doc.html`.
  - `rewriteLinks(doc, context)`: when `context.baseUrl` is non-empty, prefixes relative `href="..."` attributes (not starting with `http://`, `https://`, `mailto:`, `#`, or `/`, stripping any leading `./`) with `context.baseUrl` joined by a single `/`.
  - `addHeadingIds(doc)`: adds lowercase slug `id="..."` attributes to `<h1>`–`<h6>` tags (stripping any inner HTML tags before slugifying, replacing non-alphanumeric runs with `-`, trimming leading/trailing `-`, suffixing duplicate slugs `-2`, `-3`, ...).
  - `tableOfContents(doc)`: populates `doc.toc` as `Array<{ level: number, id: string, text: string }>` from all `<h1>`–`<h6>` headings in `doc.html` (stripping any inner HTML tags from `text`).
- `applyTransforms(doc, transforms, context = {})`: runs each transform function in order, passing the output of one to the next, and returns the final `doc`.

### 5. `src/pipeline.mjs`

Export `createPipeline(options = {})`:

- Returns a pipeline instance `{ process(raw, callOptions = {}), use(transform), getStats(), resetStats() }`.
- Pipeline options (all optional):
  - `vars`: base template variables object (default `{}`).
  - `strictTemplates`: boolean (default `false`).
  - `fallback`: string for missing template keys when not strict (default `""`).
  - `baseUrl`: string passed to `rewriteLinks` when set.
  - `stripComments`: boolean (default `true`).
  - `addHeadingIds`: boolean (default `true`).
  - `toc`: boolean (default `false`); when `true`, runs `tableOfContents` (otherwise `toc` in output is `[]`).
  - `transforms`: optional initial array of custom transform functions.
- `process(raw, callOptions = {})`:
  - Merges per-call overrides (`vars`, `baseUrl`, `toc`, `stripComments`, `addHeadingIds`, `strictTemplates`, `fallback`) with pipeline options without mutating the pipeline's defaults.
  - Template variables are merged in precedence order: `{ ...pipelineVars, ...meta, ...callVars }`.
  - Runs stages in order: `parseFrontmatter` -> `renderTemplate` -> `renderMarkdown` -> enabled built-in transforms (`stripComments`, `addHeadingIds`, `rewriteLinks`, `tableOfContents`) -> registered custom transforms.
  - Updates THIS pipeline's stats (`processed += 1`, `totalChars += raw.length`) and returns `{ meta, html, toc }`.
- `use(transform)`: throws `TypeError` if `transform` is not a function; appends it to THIS pipeline instance only and returns the pipeline for chaining.
- `getStats()`: returns `{ processed, totalChars }` for THIS pipeline instance (isolated from all other instances and from `processDocument`).
- `resetStats()`: resets THIS pipeline instance's `processed` and `totalChars` to `0`.

### 6. Backwards compatibility & structural requirements

- `src/processor.mjs` must remain as a thin compatibility wrapper (at most **80 non-empty lines**) that imports from `./pipeline.mjs` and exports `processDocument(raw, options = {})` with the same output `{ meta, html, toc }` — and with no cross-call cache leaking stale results when options differ.
- Dependency direction must be acyclic:
  - `src/frontmatter.mjs`, `src/template.mjs`, `src/markdown.mjs`, and `src/transforms.mjs` must NOT import `./pipeline.mjs` or `./processor.mjs`.
  - `src/pipeline.mjs` must NOT import `./processor.mjs`.
- No mutable state may be shared at module scope across `createPipeline()` instances.
- `src/cli.mjs` and existing visible tests (`node --test`) must continue to pass.

## Running tests

```bash
node --test
```
