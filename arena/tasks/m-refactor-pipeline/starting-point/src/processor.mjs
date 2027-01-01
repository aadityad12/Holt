const renderCache = new Map();
let globalProcessed = 0;
let globalChars = 0;

function escapeHtml(str) {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return Number(s);
  }
  return s;
}

function lookupPath(obj, pathStr) {
  const parts = pathStr.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function renderInline(text) {
  let out = escapeHtml(text);
  const codeSpans = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    const token = `\uE000CODE${codeSpans.length}\uE001`;
    codeSpans.push(`<code>${code}</code>`);
    return token;
  });
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    return `<a href="${href}">${label}</a>`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(/\uE000CODE(\d+)\uE001/g, (_, idx) => codeSpans[Number(idx)]);
  return out;
}

function slugify(text) {
  return (
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

export function getGlobalStats() {
  return { processed: globalProcessed, totalChars: globalChars };
}

export function processDocument(raw, options = {}) {
  if (typeof raw !== "string") {
    throw new TypeError("Document must be a string");
  }
  globalProcessed += 1;
  globalChars += raw.length;

  if (options.useCache === true && renderCache.has(raw)) {
    return renderCache.get(raw);
  }

  // Frontmatter extraction
  const meta = {};
  let body = raw;
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    const endAtEof = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
    if (endAtEof !== -1) {
      const fmBlock = normalized.slice(4, endAtEof);
      for (const line of fmBlock.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const colon = trimmed.indexOf(":");
        if (colon === -1) continue;
        const key = trimmed.slice(0, colon).trim();
        const val = trimmed.slice(colon + 1);
        if (key) meta[key] = parseScalar(val);
      }
      body = endIdx !== -1 ? normalized.slice(endIdx + 5) : "";
    }
  }

  // Template rendering
  const vars = { ...meta, ...(options.vars ?? {}) };
  const strict = options.strictTemplates === true;
  const fallback = options.fallback ?? "";
  const renderedMd = body.replace(/\{\{([^{}]+)\}\}/g, (_, expr) => {
    const segments = expr.split("|").map((s) => s.trim());
    const keyPath = segments[0];
    let val = lookupPath(vars, keyPath);
    for (let i = 1; i < segments.length; i += 1) {
      const filter = segments[i];
      if (filter === "upper") {
        if (val !== undefined && val !== null) val = String(val).toUpperCase();
      } else if (filter === "lower") {
        if (val !== undefined && val !== null) val = String(val).toLowerCase();
      } else if (filter === "trim") {
        if (val !== undefined && val !== null) val = String(val).trim();
      } else if (filter.startsWith("default:")) {
        if (val === undefined || val === null || val === "") {
          val = filter.slice("default:".length);
        }
      }
    }
    if (val === undefined || val === null) {
      if (strict) throw new ReferenceError(`Missing template variable: ${keyPath}`);
      return fallback;
    }
    return String(val);
  });

  // Markdown rendering
  const lines = renderedMd.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }
    if (/^<!--[\s\S]*-->$/.test(line.trim())) {
      blocks.push(line.trim());
      i += 1;
      continue;
    }
    const fence = /^```([A-Za-z0-9_-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const cls = lang ? ` class="language-${lang}"` : "";
      blocks.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(`<blockquote><p>${renderInline(qLines.join(" "))}</p></blockquote>`);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim().length > 0 &&
      !/^(?:#{1,6}\s|```|>\s?|[-*]\s+|\d+\.\s+|<!--)/.test(lines[i])
    ) {
      pLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push(`<p>${renderInline(pLines.join(" "))}</p>`);
  }

  let html = blocks.join("\n");

  // Built-in transforms fused inline
  if (options.stripComments !== false) {
    html = html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }

  if (options.addHeadingIds !== false) {
    const used = new Map();
    html = html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_, lvl, inner) => {
      const base = slugify(inner);
      const seen = used.get(base) ?? 0;
      used.set(base, seen + 1);
      const id = seen === 0 ? base : `${base}-${seen + 1}`;
      return `<h${lvl} id="${id}">${inner}</h${lvl}>`;
    });
  }

  if (options.baseUrl) {
    const cleanBase = options.baseUrl.replace(/\/+$/, "");
    html = html.replace(/href="([^"]+)"/g, (full, href) => {
      if (/^(?:https?:\/\/|mailto:|#|\/)/.test(href)) return full;
      const cleanHref = href.replace(/^\.\//, "");
      return `href="${cleanBase}/${cleanHref}"`;
    });
  }

  const toc = [];
  if (options.toc === true) {
    const re = /<h([1-6])(?:\s+id="([^"]*)")?>([\s\S]*?)<\/h\1>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      toc.push({
        level: Number(m[1]),
        id: m[2] ?? "",
        text: m[3].replace(/<[^>]+>/g, ""),
      });
    }
  }

  const result = { meta, html, toc };
  if (options.useCache === true) {
    renderCache.set(raw, result);
  }
  return result;
}
