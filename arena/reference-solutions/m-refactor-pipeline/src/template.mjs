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

export function renderTemplate(text, vars = {}, options = {}) {
  if (typeof text !== "string") {
    throw new TypeError("Template text must be a string");
  }
  const strict = options.strict === true;
  const fallback = options.fallback ?? "";

  return text.replace(/\{\{([^{}]+)\}\}/g, (_, expr) => {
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
      if (strict) {
        throw new ReferenceError(`Missing template variable: ${keyPath}`);
      }
      return fallback;
    }
    return String(val);
  });
}
