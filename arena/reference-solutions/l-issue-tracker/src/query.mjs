import { PRIORITY_RANK, TrackerError, VALID_STATUSES } from "./store.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMP_OPS = ["<=", ">=", "!=", "<", ">", "="];

function tokenize(text) {
  const tokens = [];
  let i = 0;

  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1;
      continue;
    }
    if (text[i] === "(") {
      tokens.push({ type: "LPAREN" });
      i += 1;
      continue;
    }
    if (text[i] === ")") {
      tokens.push({ type: "RPAREN" });
      i += 1;
      continue;
    }
    if (text[i] === '"') {
      let val = "";
      i += 1;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "\\") {
          if (i + 1 >= text.length) {
            throw new TrackerError("QUERY_SYNTAX", "Unterminated escape in quoted string");
          }
          const next = text[i + 1];
          if (next === '"' || next === "\\") {
            val += next;
            i += 2;
            continue;
          }
          throw new TrackerError("QUERY_SYNTAX", `Unsupported escape \\${next} in query`);
        }
        if (text[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        val += text[i];
        i += 1;
      }
      if (!closed) {
        throw new TrackerError("QUERY_SYNTAX", "Unclosed quote in query");
      }
      if (val.length === 0) {
        throw new TrackerError("QUERY_SYNTAX", "Empty quoted phrase in query");
      }
      tokens.push({ type: "PHRASE", value: val });
      continue;
    }

    let start = i;
    while (i < text.length && !/[\s()"]/.test(text[i])) {
      i += 1;
    }
    const raw = text.slice(start, i);
    if (raw === "AND") tokens.push({ type: "AND" });
    else if (raw === "OR") tokens.push({ type: "OR" });
    else if (raw === "NOT") tokens.push({ type: "NOT" });
    else tokens.push({ type: "WORD", value: raw });
  }

  return tokens;
}

function splitOpValue(raw) {
  for (const op of COMP_OPS) {
    if (raw.startsWith(op)) {
      return { op, val: raw.slice(op.length) };
    }
  }
  return { op: "=", val: raw };
}

function parseFieldTerm(field, rawValue) {
  if (rawValue.length === 0) {
    throw new TrackerError("QUERY_SYNTAX", `Empty value for field "${field}"`);
  }
  if (field === "status") {
    if (!VALID_STATUSES.has(rawValue)) {
      throw new TrackerError("QUERY_SYNTAX", `Invalid status value: ${rawValue}`);
    }
    return { type: "FIELD", field: "status", value: rawValue };
  }
  if (field === "priority") {
    const { op, val } = splitOpValue(rawValue);
    if (!Object.hasOwn(PRIORITY_RANK, val)) {
      throw new TrackerError("QUERY_SYNTAX", `Invalid priority value: ${rawValue}`);
    }
    return { type: "FIELD", field: "priority", op, value: PRIORITY_RANK[val] };
  }
  if (field === "id") {
    const { op, val } = splitOpValue(rawValue);
    if (!/^[1-9]\d*$/.test(val)) {
      throw new TrackerError("QUERY_SYNTAX", `Invalid id value: ${rawValue}`);
    }
    return { type: "FIELD", field: "id", op, value: Number(val) };
  }
  if (field === "label") {
    return { type: "FIELD", field: "label", value: rawValue.toLowerCase() };
  }
  if (field === "assignee") {
    return { type: "FIELD", field: "assignee", value: rawValue.toLowerCase() };
  }
  if (field === "is") {
    if (!["open", "closed", "assigned", "unassigned", "blocked", "unblocked"].includes(rawValue)) {
      throw new TrackerError("QUERY_SYNTAX", `Invalid is: value: ${rawValue}`);
    }
    return { type: "FIELD", field: "is", value: rawValue };
  }
  if (field === "has") {
    if (rawValue !== "comments" && rawValue !== "labels") {
      throw new TrackerError("QUERY_SYNTAX", `Invalid has: value: ${rawValue}`);
    }
    return { type: "FIELD", field: "has", value: rawValue };
  }
  if (field === "created") {
    const { op, val } = splitOpValue(rawValue);
    if (!DATE_RE.test(val)) {
      throw new TrackerError("QUERY_SYNTAX", `Invalid created date: ${rawValue}`);
    }
    return { type: "FIELD", field: "created", op, value: val };
  }
  throw new TrackerError("QUERY_SYNTAX", `Unknown query field: ${field}`);
}

export function parseQuery(text) {
  if (typeof text !== "string") {
    throw new TrackerError("QUERY_SYNTAX", "Query must be a string");
  }
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    return { type: "ALL" };
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "OR") {
      consume();
      const right = parseAnd();
      left = { type: "OR", left, right };
    }
    return left;
  }

  function canStartFactor(tok) {
    if (!tok) return false;
    return (
      tok.type === "LPAREN" || tok.type === "NOT" || tok.type === "WORD" || tok.type === "PHRASE"
    );
  }

  function parseAnd() {
    let left = parseNot();
    while (true) {
      if (peek()?.type === "AND") {
        consume();
        const right = parseNot();
        left = { type: "AND", left, right };
      } else if (canStartFactor(peek())) {
        const right = parseNot();
        left = { type: "AND", left, right };
      } else {
        break;
      }
    }
    return left;
  }

  function parseNot() {
    if (peek()?.type === "NOT") {
      consume();
      return { type: "NOT", expr: parseNot() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new TrackerError("QUERY_SYNTAX", "Unexpected end of query");
    }
    if (tok.type === "LPAREN") {
      consume();
      const inner = parseOr();
      if (peek()?.type !== "RPAREN") {
        throw new TrackerError("QUERY_SYNTAX", "Missing closing parenthesis");
      }
      consume();
      return inner;
    }
    if (tok.type === "PHRASE") {
      consume();
      return { type: "TEXT", value: tok.value.toLowerCase() };
    }
    if (tok.type === "WORD") {
      consume();
      let word = tok.value;
      let negated = false;
      if (word.startsWith("-")) {
        negated = true;
        word = word.slice(1);
        if (word.length === 0) {
          throw new TrackerError("QUERY_SYNTAX", "Dangling '-' negation");
        }
      }
      let node;
      const colonIdx = word.indexOf(":");
      if (colonIdx > 0) {
        node = parseFieldTerm(word.slice(0, colonIdx), word.slice(colonIdx + 1));
      } else {
        node = { type: "TEXT", value: word.toLowerCase() };
      }
      return negated ? { type: "NOT", expr: node } : node;
    }
    throw new TrackerError("QUERY_SYNTAX", `Unexpected token in query: ${tok.type}`);
  }

  const ast = parseOr();
  if (pos !== tokens.length) {
    throw new TrackerError("QUERY_SYNTAX", "Unexpected trailing token in query");
  }
  return ast;
}

function compareOrdered(actual, op, expected) {
  if (op === "=") return actual === expected;
  if (op === "!=") return actual !== expected;
  if (op === ">") return actual > expected;
  if (op === ">=") return actual >= expected;
  if (op === "<") return actual < expected;
  if (op === "<=") return actual <= expected;
  return false;
}

function computeBlocked(issue, context) {
  if (issue.status === "closed") return false;
  if (!Array.isArray(issue.blocked_by) || issue.blocked_by.length === 0) return false;
  const byId = context.issuesById;
  if (!byId) return issue.blocked_by.length > 0;
  for (const depId of issue.blocked_by) {
    const dep = byId instanceof Map ? byId.get(depId) : byId[depId];
    if (dep && dep.status !== "closed") return true;
  }
  return false;
}

function evalNode(issue, node, context) {
  if (node.type === "ALL") return true;
  if (node.type === "NOT") return !evalNode(issue, node.expr, context);
  if (node.type === "AND") {
    return evalNode(issue, node.left, context) && evalNode(issue, node.right, context);
  }
  if (node.type === "OR") {
    return evalNode(issue, node.left, context) || evalNode(issue, node.right, context);
  }
  if (node.type === "TEXT") {
    const needle = node.value;
    if (issue.title.toLowerCase().includes(needle)) return true;
    if ((issue.body ?? "").toLowerCase().includes(needle)) return true;
    for (const c of issue.comments ?? []) {
      if ((c.body ?? "").toLowerCase().includes(needle)) return true;
    }
    return false;
  }
  if (node.type === "FIELD") {
    switch (node.field) {
      case "status":
        return issue.status === node.value;
      case "priority":
        return compareOrdered(PRIORITY_RANK[issue.priority], node.op, node.value);
      case "id":
        return compareOrdered(issue.id, node.op, node.value);
      case "label":
        return Array.isArray(issue.labels) && issue.labels.includes(node.value);
      case "assignee":
        return typeof issue.assignee === "string" && issue.assignee.toLowerCase() === node.value;
      case "is":
        if (node.value === "open") return issue.status === "open";
        if (node.value === "closed") return issue.status === "closed";
        if (node.value === "assigned") return issue.assignee !== null;
        if (node.value === "unassigned") return issue.assignee === null;
        if (node.value === "blocked") return computeBlocked(issue, context);
        if (node.value === "unblocked") return !computeBlocked(issue, context);
        return false;
      case "has":
        if (node.value === "comments") return (issue.comments?.length ?? 0) > 0;
        if (node.value === "labels") return (issue.labels?.length ?? 0) > 0;
        return false;
      case "created":
        return compareOrdered(String(issue.created_at ?? "").slice(0, 10), node.op, node.value);
      default:
        return false;
    }
  }
  return false;
}

export function matchesQuery(issue, queryOrAst, context = {}) {
  const ast = typeof queryOrAst === "string" ? parseQuery(queryOrAst) : queryOrAst;
  if (ast === null || typeof ast !== "object") {
    throw new TrackerError("QUERY_SYNTAX", "Invalid query AST");
  }
  return evalNode(issue, ast, context);
}
