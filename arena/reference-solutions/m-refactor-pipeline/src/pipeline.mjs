import { parseFrontmatter } from "./frontmatter.mjs";
import { renderMarkdown } from "./markdown.mjs";
import { renderTemplate } from "./template.mjs";
import { applyTransforms, builtinTransforms } from "./transforms.mjs";

export function createPipeline(options = {}) {
  const baseOptions = {
    vars: { ...(options.vars ?? {}) },
    strictTemplates: options.strictTemplates === true,
    fallback: options.fallback ?? "",
    baseUrl: options.baseUrl,
    stripComments: options.stripComments !== false,
    addHeadingIds: options.addHeadingIds !== false,
    toc: options.toc === true,
  };

  const customTransforms = [];
  if (Array.isArray(options.transforms)) {
    for (const fn of options.transforms) {
      if (typeof fn !== "function") {
        throw new TypeError("Transform must be a function");
      }
      customTransforms.push(fn);
    }
  }

  let processed = 0;
  let totalChars = 0;

  const pipeline = {
    use(transform) {
      if (typeof transform !== "function") {
        throw new TypeError("Transform must be a function");
      }
      customTransforms.push(transform);
      return pipeline;
    },

    process(raw, callOptions = {}) {
      if (typeof raw !== "string") {
        throw new TypeError("Document must be a string");
      }
      const opts = {
        strictTemplates: callOptions.strictTemplates ?? baseOptions.strictTemplates,
        fallback: callOptions.fallback ?? baseOptions.fallback,
        baseUrl: callOptions.baseUrl !== undefined ? callOptions.baseUrl : baseOptions.baseUrl,
        stripComments: callOptions.stripComments ?? baseOptions.stripComments,
        addHeadingIds: callOptions.addHeadingIds ?? baseOptions.addHeadingIds,
        toc: callOptions.toc ?? baseOptions.toc,
      };

      const { meta, body } = parseFrontmatter(raw);
      const mergedVars = {
        ...baseOptions.vars,
        ...meta,
        ...(callOptions.vars ?? {}),
      };
      const markdown = renderTemplate(body, mergedVars, {
        strict: opts.strictTemplates,
        fallback: opts.fallback,
      });
      const html = renderMarkdown(markdown);

      const activeTransforms = [];
      if (opts.stripComments) activeTransforms.push(builtinTransforms.stripComments);
      if (opts.addHeadingIds) activeTransforms.push(builtinTransforms.addHeadingIds);
      if (opts.baseUrl) activeTransforms.push(builtinTransforms.rewriteLinks);
      if (opts.toc) activeTransforms.push(builtinTransforms.tableOfContents);
      activeTransforms.push(...customTransforms);

      const finalDoc = applyTransforms({ meta, markdown, html, toc: [] }, activeTransforms, {
        baseUrl: opts.baseUrl,
        vars: mergedVars,
      });

      processed += 1;
      totalChars += raw.length;
      return { meta: finalDoc.meta, html: finalDoc.html, toc: finalDoc.toc };
    },

    getStats() {
      return { processed, totalChars };
    },

    resetStats() {
      processed = 0;
      totalChars = 0;
    },
  };

  return pipeline;
}
