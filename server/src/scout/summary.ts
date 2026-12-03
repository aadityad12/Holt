import type {
  DashboardPayload,
  InboxItem,
  ScoutSummaryResponse,
  ScoutSyncStatus,
} from "@holt/shared";

/** Item fields too large for the summary. The item route returns them. */
export const HEAVY_ITEM_KEYS: ReadonlySet<string> = new Set(["patch", "pr", "post", "briefing"]);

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

/**
 * A copy of `item` without the heavy fields, `followup.patch` included. The
 * item itself is not changed.
 */
function stripped(item: InboxItem): InboxItem {
  const copy = Object.fromEntries(
    Object.entries(item).filter(([key]) => !HEAVY_ITEM_KEYS.has(key)),
  ) as InboxItem;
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
 * Spare nesting for the wrappers of a response and for a deeper call stack than
 * the one the check runs on.
 */
const SPARE_DEPTH = 500;

/**
 * False when a response made from these values could not be written as JSON:
 * JSON.parse reads nesting far deeper than JSON.stringify can write.
 */
export function canSerialize(values: Iterable<unknown>): boolean {
  try {
    for (const value of values) {
      let wrapped = value;
      for (let depth = 0; depth < SPARE_DEPTH; depth += 1) {
        wrapped = [wrapped];
      }
      JSON.stringify(wrapped);
    }
    return true;
  } catch {
    return false;
  }
}

export function withSync(body: SummaryBody, sync: ScoutSyncStatus): ScoutSummaryResponse {
  return { ...body, sync };
}
