import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  AUDIT_RESULTS,
  queryAudit,
  type AuditQuery,
  type AuditResult,
  type AuditRow,
} from "./audit.js";
import { holtLogo } from "./brand.js";
import type { Db } from "./db.js";
import { escapeHtml, markup, type SafeHtml } from "./html.js";
import { PAGE_BASE_STYLE } from "./page-style.js";

/** Rows per page when no limit is given. */
export const DEFAULT_AUDIT_LIMIT = 100;
/** The most rows one request returns. A larger limit is lowered to this. */
export const MAX_AUDIT_LIMIT = 500;

/** What an action prefix filter may contain: the characters of an action name. */
const ACTION_PREFIX = /^[a-z0-9_.]{0,64}$/;
const WHOLE_NUMBER = /^[0-9]{1,15}$/;

const TIME_ZONES = new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]);
// Include ":" so a resolved numeric offset such as "+05:30" works in paging links.
const TIME_ZONE_NAME = /^[A-Za-z0-9_+/:-]{1,64}$/;

export interface ParsedAuditQuery {
  limit: number;
  before: number | undefined;
  /** The action prefix, or "" for all actions. */
  action: string;
  /** The result filter, or "" for all results. */
  result: AuditResult | "";
  tz?: string;
}

export type AuditQueryParse =
  { ok: true; query: ParsedAuditQuery } | { ok: false; problem: string };

/**
 * Reads `limit`, `before`, `action` and `result` from a parsed query string.
 * An empty value means "not given" (a GET form sends empty fields). A
 * parameter given twice, a limit or `before` that is not a whole number of at
 * least 1, an action prefix with characters no action name has, or an unknown
 * result is a problem. A limit above MAX_AUDIT_LIMIT is lowered to it. Other
 * parameters are ignored. The HTML page also accepts a supported time zone.
 */
export function parseAuditQuery(raw: unknown, page = false): AuditQueryParse {
  const source = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const values: Record<string, string> = {};
  for (const name of ["limit", "before", "action", "result"]) {
    const value = Object.hasOwn(source, name) ? source[name] : undefined;
    if (value === undefined) {
      values[name] = "";
    } else if (typeof value === "string") {
      values[name] = value;
    } else {
      return { ok: false, problem: `${name} may be given only once` };
    }
  }
  const { limit: limitText = "", before: beforeText = "", action = "", result = "" } = values;

  let limit = DEFAULT_AUDIT_LIMIT;
  if (limitText !== "") {
    limit = WHOLE_NUMBER.test(limitText) ? Number(limitText) : 0;
    if (limit < 1) {
      return { ok: false, problem: "limit must be a whole number of at least 1" };
    }
    limit = Math.min(limit, MAX_AUDIT_LIMIT);
  }
  let before: number | undefined;
  if (beforeText !== "") {
    before = WHOLE_NUMBER.test(beforeText) ? Number(beforeText) : 0;
    if (before < 1) {
      return { ok: false, problem: "before must be a whole number of at least 1" };
    }
  }
  if (!ACTION_PREFIX.test(action)) {
    return {
      ok: false,
      problem: "the action prefix may only use a-z, 0-9, _ and . (at most 64 characters)",
    };
  }
  if (result !== "" && !(AUDIT_RESULTS as readonly string[]).includes(result)) {
    return { ok: false, problem: "result must be ok, refused or error" };
  }
  const query: ParsedAuditQuery = { limit, before, action, result: result as AuditResult | "" };
  if (page && Object.hasOwn(source, "tz") && source["tz"] !== "") {
    const rawZone = source["tz"];
    const tz = typeof rawZone === "string" ? rawZone.replace(/^−/, "-") : "";
    if (!TIME_ZONE_NAME.test(tz)) {
      return { ok: false, problem: "Choose a time zone from the list." };
    }
    try {
      query.tz = new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone;
    } catch {
      return { ok: false, problem: "Choose a time zone from the list." };
    }
  }
  return { ok: true, query };
}

/** One page of rows, newest first, and whether older rows exist. */
function readPage(db: Db, query: ParsedAuditQuery): { rows: AuditRow[]; more: boolean } {
  const filter: AuditQuery = {
    limit: query.limit + 1,
    before: query.before,
    actionPrefix: query.action,
    result: query.result === "" ? undefined : query.result,
  };
  const rows = queryAudit(db, filter);
  return { rows: rows.slice(0, query.limit), more: rows.length > query.limit };
}

function parseDetail(detail: string): unknown {
  try {
    return JSON.parse(detail) as unknown;
  } catch {
    return detail;
  }
}

/**
 * `GET /api/audit`, read only. Registered inside the /api plugin, behind its
 * sign-in hook. There is deliberately no route that writes or deletes.
 */
export function registerAuditApi(api: FastifyInstance, db: Db): void {
  api.get("/audit", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = parseAuditQuery(request.query);
    if (!parsed.ok) {
      return reply.code(400).send({ error: "bad_request" });
    }
    const { rows, more } = readPage(db, parsed.query);
    return {
      entries: rows.map((row) => ({ ...row, detail: parseDetail(row.detail) })),
      next_before: more ? (rows.at(-1)?.id ?? null) : null,
    };
  });
}

/**
 * The page's only style. It may hold none of & < > " ', so it is the same
 * text escaped or not, and the CSP below allows exactly this text by hash.
 */
const STYLE =
  PAGE_BASE_STYLE +
  "body{padding:0 1.25rem 1.5rem}" +
  ".top{display:flex;justify-content:space-between;align-items:center;margin:0 -1.25rem 1.5rem;padding:0.75rem 1.25rem;" +
  "border-bottom:1px solid var(--line);background:var(--bg);font-weight:600}" +
  "form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:0.75rem;margin-bottom:1rem}" +
  "label{flex:0 1 14rem;min-width:0}" +
  ".clear{display:inline-block;padding:0.625rem 0;font-size:var(--text-sm);font-weight:600}" +
  ".note,.pages{color:var(--muted);font-size:var(--text-sm)}" +
  ".pages{margin-top:1rem}.pages a{display:inline-block;margin-right:1rem;padding:0.5rem 0;" +
  "font-weight:600;text-transform:capitalize}" +
  ".bad{color:var(--red);font-weight:600}.warn{color:var(--amber);font-weight:600}" +
  "table{width:100%;border-collapse:collapse}" +
  "th,td{padding:0.625rem 0.75rem;border-bottom:1px solid var(--line);text-align:left;" +
  "vertical-align:baseline;overflow-wrap:anywhere}" +
  "th{background:var(--surface-alt);color:var(--muted);font-size:var(--text-xs);" +
  "font-weight:600;white-space:nowrap}" +
  "td{min-width:6rem;color:var(--muted);font-size:var(--text-sm)}" +
  "td:nth-child(1){min-width:9.5rem;color:var(--ink);font-variant-numeric:tabular-nums}" +
  "td:nth-child(2){min-width:9rem;color:var(--ink);font-size:var(--text-base);font-weight:600}" +
  "td:nth-child(3),td:nth-child(8){min-width:0;white-space:nowrap}" +
  "td code{font-size:var(--text-xs);white-space:pre-wrap}" +
  // Too narrow for eight columns: each entry is a block, its time and action first.
  "@media (max-width:68rem){thead{display:none}table,tbody{display:block}" +
  "tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0.125rem 1rem;" +
  "padding:0.875rem 0;border-bottom:1px solid var(--line)}" +
  "td{grid-column:1/-1;padding:0;border:0}td:empty{display:none}" +
  "td:nth-child(1),td:nth-child(2){grid-column:1}" +
  "td:nth-child(1),td:nth-child(8){grid-row:1}td:nth-child(2),td:nth-child(3){grid-row:2}" +
  "td:nth-child(3),td:nth-child(8){grid-column:2;text-align:right}" +
  "td[data-label]::before{content:attr(data-label);display:inline-block;width:4rem;font-weight:600}}" +
  "@media (max-width:640px){body{padding:0 1rem 1rem}.top{margin:0 -1rem 0.75rem;padding:0.5rem 1rem}h1{margin-bottom:0.75rem}" +
  // Action and result share a row. Zone names need the full width.
  "form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0.5rem 0.75rem;margin-bottom:0.75rem}" +
  "form label:last-of-type,form button:last-child{grid-column:1/-1}" +
  ".clear{min-height:2.75rem;justify-self:center}.note{margin-bottom:0.25rem}}";
if (escapeHtml(STYLE) !== STYLE) {
  throw new Error("the audit page style may not contain characters HTML escapes");
}

/**
 * No script of any kind may run (no script-src, so default-src 'none'
 * applies), the only style is the one above, and the form may submit only to
 * this origin.
 */
export const AUDIT_PAGE_CSP =
  "default-src 'none'; " +
  `style-src 'sha256-${createHash("sha256").update(STYLE, "utf8").digest("base64")}'; ` +
  "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function pageLink(query: ParsedAuditQuery, before: number | undefined): string {
  const params = new URLSearchParams();
  if (query.limit !== DEFAULT_AUDIT_LIMIT) {
    params.set("limit", String(query.limit));
  }
  if (before !== undefined) {
    params.set("before", String(before));
  }
  if (query.action !== "") {
    params.set("action", query.action);
  }
  if (query.result !== "") {
    params.set("result", query.result);
  }
  if (query.tz !== undefined) {
    params.set("tz", query.tz);
  }
  const text = params.toString();
  return text === "" ? "/audit" : `/audit?${text}`;
}

/** Each result differs by its mark and word, not by colour alone. */
function resultCell(result: string): SafeHtml {
  if (result === "ok") return markup`✓ ${result}`;
  return result === "refused"
    ? markup`<span class="warn">⊘ ${result}</span>`
    : markup`<span class="bad">✗ ${result}</span>`;
}

function rowHtml(row: AuditRow, localTime: Intl.DateTimeFormat | undefined): SafeHtml {
  let shown = row.ts.replace("T", " ").replace(/Z$/, " UTC");
  if (localTime !== undefined) {
    const instant = Date.parse(row.ts);
    if (Number.isFinite(instant)) {
      shown += ` (${localTime.format(instant)} ${localTime.resolvedOptions().timeZone})`;
    }
  }
  return markup`<tr>
<td><time datetime="${row.ts}">${shown}</time></td>
<td>${row.action}</td>
<td>${resultCell(row.result)}</td>
<td data-label="Target">${row.target}</td>
<td data-label="Actor">${row.actor}</td>
<td data-label="Peer">${row.peer}</td>
<td><code>${row.detail}</code></td>
<td>${row.id}</td>
</tr>
`;
}

function option(value: string, chosen: string): SafeHtml {
  const selected = value === chosen ? markup` selected` : "";
  return markup`<option value="${value}"${selected}>${value === "" ? "any" : value}</option>`;
}

/**
 * The whole page. Every value goes through the `markup` template, which
 * escapes it. `problem` is shown instead of rows when the query was not valid.
 */
export function renderAuditPage(
  query: ParsedAuditQuery,
  rows: readonly AuditRow[],
  more: boolean,
  problem?: string,
): string {
  const options = (["", ...AUDIT_RESULTS] as const).map((value) => option(value, query.result));
  const zone = query.tz ?? "UTC";
  const zones = Array.from(TIME_ZONES, (value) => option(value, zone));
  if (!TIME_ZONES.has(zone)) zones.push(option(zone, zone));
  const localTime =
    zone === "UTC"
      ? undefined
      : new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "medium",
          timeStyle: "medium",
        });
  const older = more ? markup`<a href="${pageLink(query, rows.at(-1)?.id)}">older</a>` : "";
  const newest =
    query.before === undefined ? "" : markup`<a href="${pageLink(query, undefined)}">newest</a>`;
  const filtered = query.action !== "" || query.result !== "";
  const clear = filtered
    ? markup`<a class="clear" href="${pageLink({ ...query, action: "", result: "" }, undefined)}">Clear filters</a>`
    : "";
  let body: SafeHtml;
  if (problem !== undefined) {
    body = markup`<p class="bad">${problem}</p>`;
  } else if (rows.length === 0) {
    body = filtered ? markup`<p>No matching entries.</p>` : markup`<p>No entries.</p>`;
  } else {
    body = markup`<table>
<thead><tr><th>Time</th><th>Action</th><th>Result</th><th>Target</th><th>Actor</th><th>Peer</th><th>Detail</th><th>#</th></tr></thead>
<tbody>
${rows.map((row) => rowHtml(row, localTime))}</tbody>
</table>`;
  }
  return markup`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Holt audit log</title>
<style>${STYLE}</style>
</head>
<body>
<p class="top">${holtLogo} <a href="/new">New chat</a></p>
<h1>Audit log</h1>
<form method="get" action="/audit">
<label>Action starts with <input name="action" value="${query.action}" maxlength="64"></label>
<label>Result <select name="result">${options}</select></label>
<label>Time zone <select name="tz">${zones}</select></label>
<button type="submit">Filter</button>
${clear}
</form>
${query.tz === undefined ? markup`<p class="note">Times are in UTC. Choose a time zone to see local times too.</p>` : ""}
${body}
<p class="pages">${newest} ${older}</p>
</body>
</html>
`.text;
}

/** `GET /audit`, a server-rendered page with no script. Register it behind the sign-in hook. */
export function registerAuditPage(app: FastifyInstance, db: Db): void {
  app.get("/audit", async (request, reply) => {
    void reply
      .header("content-type", "text/html; charset=utf-8")
      .header("content-security-policy", AUDIT_PAGE_CSP)
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer");
    const parsed = parseAuditQuery(request.query, true);
    if (!parsed.ok) {
      const fallback: ParsedAuditQuery = {
        limit: DEFAULT_AUDIT_LIMIT,
        before: undefined,
        action: "",
        result: "",
      };
      return reply.code(400).send(renderAuditPage(fallback, [], false, parsed.problem));
    }
    const { rows, more } = readPage(db, parsed.query);
    return reply.send(renderAuditPage(parsed.query, rows, more));
  });
}
