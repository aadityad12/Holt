import { createPipeline } from "./pipeline.mjs";

export function processDocument(raw, options = {}) {
  const pipeline = createPipeline({
    vars: options.vars,
    strictTemplates: options.strictTemplates,
    fallback: options.fallback,
    baseUrl: options.baseUrl,
    stripComments: options.stripComments,
    addHeadingIds: options.addHeadingIds,
    toc: options.toc,
    transforms: options.transforms,
  });
  return pipeline.process(raw);
}
