import type {
  DashboardPayload,
  InboxItem,
  ScoutSummaryResponse,
  ScoutSyncStatus,
} from "@holt/shared";

/** Item fields too large for the summary. The item route returns them. */
export const HEAVY_ITEM_KEYS: ReadonlySet<string> = new Set(["patch", "pr", "post", "briefing"]);

/** Small scalar metadata fields kept on `briefing` in the summary. */
const SUMMARY_BRIEFING_META_KEYS = ["difficulty", "time_estimate"] as const;
const MAX_SUMMARY_META_CHARS = 64;

export type SummaryBody = Omit<ScoutSummaryResponse, "sync">;

/** The summary before any valid `dashboard.json` has been read. */
export function emptySummary(): SummaryBody {
  return {
    generated_at: null,
    to_do: 0,
    note: "",
    login: "",
    inbox: [],
    in_flight: [],
    limits: null,
    portfolio: { merged_prs: 0, open_prs: 0, projects_with_merged_pr: 0, total_projects: 0 },
    log: { actions: [], runs: [] },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/**
 * A copy of `item` without the heavy fields, `followup.patch` included, keeping
 * only small scalar metadata (`mode`, `difficulty`, `time_estimate`) from
 * `briefing`. The item itself is not changed.
 */
function stripped(item: InboxItem): InboxItem {
  const copy = Object.fromEntries(
    Object.entries(item).filter(([key]) => !HEAVY_ITEM_KEYS.has(key)),
  ) as InboxItem;
  const rawBriefing = item["briefing"];
  if (isPlainObject(rawBriefing)) {
    const briefingMeta: Record<string, string | number | boolean | null> = {};
    if ("mode" in rawBriefing && rawBriefing["mode"] !== undefined) {
      briefingMeta["mode"] =
        typeof rawBriefing["mode"] === "string"
          ? rawBriefing["mode"].slice(0, MAX_SUMMARY_META_CHARS)
          : null;
    }
    for (const key of SUMMARY_BRIEFING_META_KEYS) {
      const value = rawBriefing[key];
      if (isScalar(value)) {
        briefingMeta[key] =
          typeof value === "string" ? value.slice(0, MAX_SUMMARY_META_CHARS) : value;
      }
    }
    copy["briefing"] = briefingMeta;
  }
  const followup = copy["followup"];
  if (isPlainObject(followup)) {
    copy["followup"] = Object.fromEntries(
      Object.entries(followup).filter(([key]) => key !== "patch"),
    );
  }
  return copy;
}

export function buildSummary(data: DashboardPayload): SummaryBody {
  const { projects } = data.portfolio;
  return {
    generated_at: data.generated_at,
    to_do: data.to_do,
    note: data.note,
    login: data.login,
    inbox: data.inbox.map((group) => ({ ...group, items: group.items.map(stripped) })),
    in_flight: data.in_flight,
    limits: data.limits,
    ...(data.run_again === undefined ? {} : { run_again: data.run_again }),
    portfolio: {
      merged_prs: data.portfolio.merged_prs,
      open_prs: data.portfolio.open_prs,
      projects_with_merged_pr: projects.filter((project) => (project.merged ?? 0) > 0).length,
      total_projects: projects.length,
    },
    log: data.log,
  };
}

/** Every inbox item by slug. When a slug repeats, the first (most urgent) group wins. */
export function itemsBySlug(data: DashboardPayload): Map<string, InboxItem> {
  const items = new Map<string, InboxItem>();
  for (const group of data.inbox) {
    for (const item of group.items) {
      if (!items.has(item.slug)) {
        items.set(item.slug, item);
      }
    }
  }
  return items;
}

/**
 * Deepest object or array nesting accepted in a dashboard. Real payloads stay
 * well under 20 levels, while V8's JSON.stringify limit is several thousand
 * frames, so 1024 leaves ample headroom and checks in linear time.
 */
const MAX_JSON_DEPTH = 1024;

/**
 * False when any value nests deeper than `MAX_JSON_DEPTH`, which could cause
 * JSON.stringify to overflow the call stack when serving a response.
 * Traverses iteratively so checking deep input never overflows either.
 */
export function canSerialize(values: Iterable<unknown>): boolean {
  const nodes: unknown[] = [];
  const depths: number[] = [];
  for (const value of values) {
    if (typeof value === "object" && value !== null) {
      nodes.push(value);
      depths.push(1);
    }
  }
  while (nodes.length > 0) {
    const value = nodes.pop();
    const depth = depths.pop() ?? 0;
    if (depth > MAX_JSON_DEPTH) {
      return false;
    }
    const nextDepth = depth + 1;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const child: unknown = value[i];
        if (typeof child === "object" && child !== null) {
          if (nextDepth > MAX_JSON_DEPTH) {
            return false;
          }
          nodes.push(child);
          depths.push(nextDepth);
        }
      }
    } else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) {
          continue;
        }
        const child = record[key];
        if (typeof child === "object" && child !== null) {
          if (nextDepth > MAX_JSON_DEPTH) {
            return false;
          }
          nodes.push(child);
          depths.push(nextDepth);
        }
      }
    }
  }
  return true;
}

export function withSync(body: SummaryBody, sync: ScoutSyncStatus): ScoutSummaryResponse {
  return { ...body, sync };
}
