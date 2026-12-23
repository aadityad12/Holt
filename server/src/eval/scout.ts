import type { DashboardPayload } from "@holt/shared";
import { canonicalItemKey } from "../dispatch/contract.js";
import { evaluationKey, evaluationTime, prStatus, type PrStatus } from "./fields.js";

type RecordValue = Record<string, unknown>;

interface ScoutPr {
  key: string;
  status: PrStatus;
  createdAt: string | null;
  mergedAt: string | null;
  waiting: 0 | 1 | null;
  changesRequested: 0 | 1 | null;
}

export interface EvaluationScoutSnapshot {
  observedAt: string | null;
  /** Missing key: unknown. Present with null: the tracked item has no PR. */
  links: ReadonlyMap<string, string | null>;
  prs: ReadonlyMap<string, ScoutPr>;
}

function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function entries(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(record).filter((item) => item !== undefined) : [];
}

function keyOf(value: unknown): string | undefined {
  const parsed = evaluationKey.safeParse(value);
  return parsed.success ? canonicalItemKey(parsed.data) : undefined;
}

function prKeyFromUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const parts = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)\/?$/i.exec(url);
  return parts === null ? undefined : keyOf(`${parts[1]}#${parts[2]}`);
}

function isoTime(value: unknown): string | null {
  const result = evaluationTime.safeParse(value);
  return result.success ? new Date(result.data).toISOString() : null;
}

function trackLink(links: Map<string, string | null>, key: string, value: RecordValue): void {
  const url = value["pr_url"];
  const current = keyOf(key);
  if (current === undefined) return;
  const pr = prKeyFromUrl(url);
  if (pr !== undefined) {
    links.set(current, pr);
  } else if (
    (url === undefined || url === null || url === "") &&
    !["pr_open", "waiting_on_you", "merged", "closed"].includes(
      typeof value["status"] === "string" ? value["status"] : "",
    )
  ) {
    links.set(current, null);
  } else {
    links.delete(current);
  }
}

function trackPr(
  prs: Map<string, ScoutPr>,
  row: RecordValue,
  inFlight = false,
): string | undefined {
  const repo = row["repo"];
  const number = row["number"];
  const key =
    prKeyFromUrl(row["url"]) ??
    (typeof repo === "string" && Number.isSafeInteger(number) && Number(number) > 0
      ? keyOf(`${repo}#${number as number}`)
      : undefined);
  if (key === undefined) return undefined;
  const parsed = prStatus.safeParse(row["status"]);
  const status = inFlight ? "open" : parsed.success ? parsed.data : "unknown";
  const rawWaiting = row["waiting_on_you"];
  const waiting =
    rawWaiting === true || (inFlight && row["status"] === "waiting_on_you")
      ? 1
      : rawWaiting === false ||
          (inFlight &&
            ["in_review", "approved_by_reviewer"].includes(
              typeof row["status"] === "string" ? row["status"] : "",
            ))
        ? 0
        : null;
  const reviews = inFlight ? row["comments"] : row["review_comments"];
  const changesRequested = entries(reviews).some(
    (review) => review["state"] === "CHANGES_REQUESTED",
  )
    ? 1
    : waiting === 0 || Array.isArray(reviews)
      ? 0
      : null;
  const previous = prs.get(key);
  prs.set(key, {
    key,
    status: status === "unknown" ? (previous?.status ?? "unknown") : status,
    createdAt: isoTime(row["created_at"]) ?? previous?.createdAt ?? null,
    mergedAt: isoTime(row["merged_at"]) ?? previous?.mergedAt ?? null,
    waiting:
      status === "merged" || status === "closed" ? null : (waiting ?? previous?.waiting ?? null),
    changesRequested:
      previous?.changesRequested === 1
        ? 1
        : (changesRequested ?? previous?.changesRequested ?? null),
  });
  return key;
}

/** Project the small set of fields evaluations can read from the accepted scout files. */
export function scoutEvaluationSnapshot(
  data: DashboardPayload,
  state: unknown,
): EvaluationScoutSnapshot {
  const links = new Map<string, string | null>();
  const prs = new Map<string, ScoutPr>();
  for (const { items } of data.inbox) {
    for (const item of items) trackLink(links, item.key, item);
  }
  for (const row of entries(data.in_flight)) {
    const key = keyOf(row["key"]);
    if (row["kind"] === "open_pr") {
      const pr = trackPr(prs, row, true);
      if (pr !== undefined && key !== undefined) links.set(key, pr);
    } else if (row["kind"] === "suggestion" && key !== undefined) {
      trackLink(links, key, {
        pr_url: prKeyFromUrl(row["url"]) === undefined ? undefined : row["url"],
        status: row["status"],
      });
    }
  }
  for (const row of [...entries(data.portfolio["featured"]), ...entries(data.portfolio["prs"])]) {
    trackPr(prs, row);
  }
  const saved = record(state);
  const suggestions = record(saved?.["suggestions"]);
  for (const [key, suggestion] of Object.entries(suggestions ?? {})) {
    const row = record(suggestion);
    if (row !== undefined) trackLink(links, key, row);
  }
  for (const contributions of [record(data["contributions"]), record(saved?.["contributions"])]) {
    for (const row of [
      ...entries(contributions?.["prs"]),
      ...entries(contributions?.["team_prs"]),
    ]) {
      const pr = trackPr(prs, row);
      const key = keyOf(row["key"]);
      if (pr !== undefined && key !== undefined) links.set(key, pr);
    }
  }
  return { observedAt: isoTime(data.generated_at), links, prs };
}
