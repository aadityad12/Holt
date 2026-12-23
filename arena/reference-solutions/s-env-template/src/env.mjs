const KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const INT_RE = /^-?\d+$/;

function parseQuoted(raw, quote) {
  let out = "";
  let i = 1;
  let closed = false;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote === '"' && ch === "\\") {
      if (i + 1 >= raw.length) {
        return { error: "unterminated escape sequence" };
      }
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else return { error: `unsupported escape sequence \\${next}` };
      i += 2;
      continue;
    }
    if (ch === quote) {
      closed = true;
      i += 1;
      break;
    }
    out += ch;
    i += 1;
  }
  if (!closed) {
    return { error: `unclosed ${quote === '"' ? "double" : "single"} quote` };
  }
  const rest = raw.slice(i).trimStart();
  if (rest.length > 0 && !rest.startsWith("#")) {
    return { error: "unexpected characters after closing quote" };
  }
  return { value: out };
}

function parseUnquoted(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "#" && i > 0 && (raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).replace(/[ \t]+$/, "");
    }
  }
  return raw.replace(/[ \t]+$/, "");
}

export function parseEnv(text) {
  const values = {};
  const errors = [];
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const trimmedStart = rawLine.replace(/^[ \t]+/, "");
    if (trimmedStart.length === 0 || trimmedStart.startsWith("#")) {
      continue;
    }
    const line = trimmedStart.replace(/^export[ \t]+/, "");
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) {
      errors.push({ line: lineNo, message: "missing '=' separator" });
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!KEY_RE.test(key)) {
      errors.push({ line: lineNo, message: `invalid key "${key}"` });
      continue;
    }
    const rawValue = line.slice(eqIndex + 1).replace(/^[ \t]+/, "");
    if (rawValue.startsWith("'") || rawValue.startsWith('"')) {
      const parsed = parseQuoted(rawValue, rawValue[0]);
      if (parsed.error !== undefined) {
        errors.push({ line: lineNo, message: parsed.error });
      } else {
        values[key] = parsed.value;
      }
    } else {
      values[key] = parseUnquoted(rawValue);
    }
  }

  return { values, errors };
}

export function validateEnv(values, schema, options = {}) {
  const strict = options.strict === true;
  const resolved = {};
  const errors = [];

  for (const [key, spec] of Object.entries(schema)) {
    const raw = Object.hasOwn(values, key) ? values[key] : undefined;
    if (raw === undefined) {
      if (Object.hasOwn(spec, "default")) {
        resolved[key] = spec.default;
      } else if (spec.required) {
        errors.push({ key, message: "is required" });
      }
      continue;
    }

    if (spec.type === "string") {
      resolved[key] = raw;
    } else if (spec.type === "int") {
      if (!INT_RE.test(raw)) {
        errors.push({ key, message: "must be an integer" });
        continue;
      }
      const num = Number(raw);
      if (!Number.isSafeInteger(num)) {
        errors.push({ key, message: "must be a safe integer" });
        continue;
      }
      if (spec.min !== undefined && num < spec.min) {
        errors.push({ key, message: `must be >= ${spec.min}` });
        continue;
      }
      if (spec.max !== undefined && num > spec.max) {
        errors.push({ key, message: `must be <= ${spec.max}` });
        continue;
      }
      resolved[key] = num;
    } else if (spec.type === "bool") {
      const lower = raw.toLowerCase();
      if (lower === "true" || lower === "1") {
        resolved[key] = true;
      } else if (lower === "false" || lower === "0") {
        resolved[key] = false;
      } else {
        errors.push({ key, message: "must be a boolean (true, false, 1, or 0)" });
      }
    } else if (spec.type === "enum") {
      if (!Array.isArray(spec.values) || !spec.values.includes(raw)) {
        errors.push({ key, message: `must be one of: ${(spec.values ?? []).join(", ")}` });
      } else {
        resolved[key] = raw;
      }
    } else {
      errors.push({ key, message: `unsupported schema type "${String(spec.type)}"` });
    }
  }

  if (strict) {
    for (const key of Object.keys(values)) {
      if (!Object.hasOwn(schema, key)) {
        errors.push({ key, message: "unknown key" });
      }
    }
  }

  errors.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: errors.length === 0, resolved, errors };
}
