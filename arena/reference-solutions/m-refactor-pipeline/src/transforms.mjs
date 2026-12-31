function slugify(text) {
  return (
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

export function stripComments(doc) {
  return {
    ...doc,
    html: doc.html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\n{2,}/g, "\n")
      .trim(),
  };
}

export function rewriteLinks(doc, context = {}) {
  if (!context.baseUrl) return doc;
  const cleanBase = context.baseUrl.replace(/\/+$/, "");
  const html = doc.html.replace(/href="([^"]+)"/g, (full, href) => {
    if (/^(?:https?:\/\/|mailto:|#|\/)/.test(href)) return full;
    const cleanHref = href.replace(/^\.\//, "");
    return `href="${cleanBase}/${cleanHref}"`;
  });
  return { ...doc, html };
}

export function addHeadingIds(doc) {
  const used = new Map();
  const html = doc.html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_, lvl, inner) => {
    const base = slugify(inner);
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    const id = seen === 0 ? base : `${base}-${seen + 1}`;
    return `<h${lvl} id="${id}">${inner}</h${lvl}>`;
  });
  return { ...doc, html };
}

export function tableOfContents(doc) {
  const toc = [];
  const re = /<h([1-6])(?:\s+id="([^"]*)")?>([\s\S]*?)<\/h\1>/g;
  let match;
  while ((match = re.exec(doc.html)) !== null) {
    toc.push({
      level: Number(match[1]),
      id: match[2] ?? "",
      text: match[3].replace(/<[^>]+>/g, ""),
    });
  }
  return { ...doc, toc };
}

export const builtinTransforms = Object.freeze({
  stripComments,
  rewriteLinks,
  addHeadingIds,
  tableOfContents,
});

export function applyTransforms(doc, transforms, context = {}) {
  let current = doc;
  for (const fn of transforms) {
    if (typeof fn !== "function") {
      throw new TypeError("Each transform must be a function");
    }
    const next = fn(current, context);
    if (next !== undefined) {
      current = next;
    }
  }
  return current;
}
