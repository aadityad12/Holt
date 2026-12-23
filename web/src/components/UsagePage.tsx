import {
  isActiveSessionStatus,
  USAGE_ESTIMATE_NOTICE,
  type UsageResponse,
  type UsageSessionRowDto,
  type UsageTotalsDto,
} from "@holt/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { fetchUsage, UnauthorizedError, usageCsvUrl, type UsageFilterParams } from "../api.js";

const USAGE_POLL_MS = 5000;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const EPOCH_DIGITS_RE = /^\d{10,16}$/;

function isValidIsoCalendarDate(value: string): boolean {
  const match = DATE_ONLY_RE.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseFilterBound(raw: string, endOfDay: boolean): number | undefined | null {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (EPOCH_DIGITS_RE.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isSafeInteger(num) ? num : null;
  }
  if (DATE_ONLY_RE.test(trimmed)) {
    if (!isValidIsoCalendarDate(trimmed)) return null;
    const start = Date.parse(`${trimmed}T00:00:00.000Z`);
    return endOfDay ? start + 86_400_000 - 1 : start;
  }
  if (ISO_DATETIME_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  }
  return null;
}

export type UsageTab = "sessions" | "models" | "time" | "projects" | "apps";
export type TimeGranularity = "day" | "week" | "month";
export type SessionSortKey =
  "session" | "key" | "provider" | "input" | "cache_read" | "output" | "total" | "cost";

export interface UsagePageProps {
  onUnauthorized: () => void;
  loadUsage?: (params: UsageFilterParams, signal: AbortSignal) => Promise<UsageResponse>;
}

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

export function formatCostUsd(cost: number | null): string {
  if (cost === null) {
    return "—";
  }
  if (cost === 0) {
    return "$0.00";
  }
  if (cost < 0.01) {
    return `$${cost.toFixed(4)}`;
  }
  return `$${cost.toFixed(2)}`;
}

function unknownPriceNote(totals: Pick<UsageTotalsDto, "unknown_count">): string | null {
  if (totals.unknown_count <= 0) {
    return null;
  }
  const noun = totals.unknown_count === 1 ? "message" : "messages";
  return `plus ${totals.unknown_count} ${noun} with unknown price`;
}

function sortSessionRows(
  rows: readonly UsageSessionRowDto[],
  sortKey: SessionSortKey,
  asc: boolean,
): UsageSessionRowDto[] {
  const dir = asc ? 1 : -1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case "session":
        cmp = (a.session_id ?? "").localeCompare(b.session_id ?? "");
        break;
      case "key":
        cmp = (a.key ?? a.app ?? "other devices").localeCompare(b.key ?? b.app ?? "other devices");
        break;
      case "provider":
        cmp = a.provider.localeCompare(b.provider);
        break;
      case "input":
        cmp = a.input_tokens - b.input_tokens;
        break;
      case "cache_read":
        cmp = a.cache_read_tokens - b.cache_read_tokens;
        break;
      case "output":
        cmp = a.output_tokens + a.reasoning_tokens - (b.output_tokens + b.reasoning_tokens);
        break;
      case "total":
        cmp = a.total_tokens - b.total_tokens;
        break;
      case "cost":
        cmp = (a.cost_usd ?? -1) - (b.cost_usd ?? -1);
        break;
    }
    return cmp * dir;
  });
}

function TotalsSummaryCard({ summary }: { summary: UsageTotalsDto }) {
  const unknownNote = unknownPriceNote(summary);
  return (
    <div className="card">
      <dl className="status-grid">
        <div className="status-item">
          <dt>Estimated cost</dt>
          <dd data-testid="usage-total-cost">{formatCostUsd(summary.cost_usd)}</dd>
        </div>
        <div className="status-item">
          <dt>Total tokens</dt>
          <dd data-testid="usage-total-tokens">{formatTokens(summary.total_tokens)}</dd>
        </div>
        <div className="status-item">
          <dt>Input / Output</dt>
          <dd>
            {formatTokens(summary.input_tokens)} /{" "}
            {formatTokens(summary.output_tokens + summary.reasoning_tokens)}
          </dd>
        </div>
        <div className="status-item">
          <dt>Cache read / write</dt>
          <dd>
            {formatTokens(summary.cache_read_tokens)} /{" "}
            {formatTokens(summary.cache_write_5m_tokens + summary.cache_write_1h_tokens)}
          </dd>
        </div>
      </dl>
      {unknownNote !== null ? (
        <p className="usage-unknown-note" role="status">
          {unknownNote}
        </p>
      ) : null}
    </div>
  );
}

export function UsagePage({ onUnauthorized, loadUsage }: UsagePageProps) {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<UsageTab>("sessions");
  const [granularity, setGranularity] = useState<TimeGranularity>("day");
  const [fromInput, setFromInput] = useState("");
  const [toInput, setToInput] = useState("");
  const [filterParams, setFilterParams] = useState<UsageFilterParams>({});
  const [sortKey, setSortKey] = useState<SessionSortKey>("cost");
  const [sortAsc, setSortAsc] = useState(false);

  const fromBound = useMemo(() => parseFilterBound(fromInput, false), [fromInput]);
  const toBound = useMemo(() => parseFilterBound(toInput, true), [toInput]);
  const filterRangeInvalid =
    fromBound !== null &&
    toBound !== null &&
    fromBound !== undefined &&
    toBound !== undefined &&
    fromBound > toBound;

  useEffect(() => {
    if (fromBound === null || toBound === null || filterRangeInvalid) {
      return;
    }
    const nextFrom = fromInput.trim() || undefined;
    const nextTo = toInput.trim() || undefined;
    setFilterParams((prev) => {
      if (prev.from === nextFrom && prev.to === nextTo) {
        return prev;
      }
      return {
        ...(nextFrom !== undefined ? { from: nextFrom } : {}),
        ...(nextTo !== undefined ? { to: nextTo } : {}),
      };
    });
  }, [fromBound, toBound, filterRangeInvalid, fromInput, toInput]);

  const load = useCallback(
    (signal: AbortSignal) => {
      const runner =
        loadUsage ??
        ((params: UsageFilterParams, sig: AbortSignal) => fetchUsage(params, { signal: sig }));
      void runner(filterParams, signal).then(
        (body) => {
          if (!signal.aborted) {
            setData(body);
            setError("");
          }
        },
        (err: unknown) => {
          if (signal.aborted) return;
          if (err instanceof UnauthorizedError) {
            onUnauthorized();
            return;
          }
          setError("Unable to load usage data.");
        },
      );
    },
    [filterParams, loadUsage, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const hasRunningSession = useMemo(() => {
    if (data === null) return false;
    return (
      data.has_active_sessions ||
      data.by_session.some((s) => s.status !== null && isActiveSessionStatus(s.status as never))
    );
  }, [data]);

  useEffect(() => {
    if (!hasRunningSession) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      load(controller.signal);
    }, USAGE_POLL_MS);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [hasRunningSession, load]);

  const sortedSessions = useMemo(
    () => (data === null ? [] : sortSessionRows(data.by_session, sortKey, sortAsc)),
    [data, sortAsc, sortKey],
  );

  const toggleSort = (nextKey: SessionSortKey) => {
    if (sortKey === nextKey) {
      setSortAsc((prev) => !prev);
    } else {
      setSortKey(nextKey);
      setSortAsc(false);
    }
  };

  const csvHref = usageCsvUrl({
    ...filterParams,
    group:
      tab === "time"
        ? granularity
        : tab === "models"
          ? "model"
          : tab === "projects"
            ? "key"
            : tab === "apps"
              ? "app"
              : "events",
  });

  const periodRows =
    data === null
      ? []
      : granularity === "day"
        ? data.by_day
        : granularity === "week"
          ? data.by_week
          : data.by_month;

  return (
    <section aria-labelledby="usage-heading">
      <h1 id="usage-heading" className="page-title">
        Usage &amp; Cost
      </h1>
      <Link to="/usage/limits">Subscription limits</Link> · <Link to="/usage/devices">Devices</Link>
      <p className="page-lead usage-disclaimer" role="note">
        {data?.disclaimer ?? USAGE_ESTIMATE_NOTICE}
      </p>
      {data !== null && data.prices.stale ? (
        <div className="usage-banner usage-banner-warn" role="alert">
          Price table was last checked on {data.prices.oldest_checked ?? data.prices.newest_checked}{" "}
          (more than 90 days ago). Estimates may be out of date.
        </div>
      ) : null}
      {data !== null && (data.skipped.unparsed > 0 || data.skipped.unknown_shape > 0) ? (
        <div className="usage-banner usage-banner-warn" role="status">
          Skipped log lines: {data.skipped.unparsed} unparsed, {data.skipped.unknown_shape} unknown
          shape.
        </div>
      ) : null}
      <div className="card usage-toolbar">
        <div className="usage-filters">
          <label className="usage-filter-field">
            <span>From (UTC date/ISO)</span>
            <input
              type="text"
              placeholder="2026-12-01"
              value={fromInput}
              onChange={(e) => setFromInput(e.target.value)}
            />
          </label>
          <label className="usage-filter-field">
            <span>To (UTC date/ISO)</span>
            <input
              type="text"
              placeholder="2026-12-31"
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
            />
          </label>
        </div>
        <div className="usage-actions">
          <a className="btn-secondary" href={csvHref} download="holt-usage.csv">
            Download CSV
          </a>
        </div>
      </div>
      {filterRangeInvalid ? (
        <p className="error-text" role="alert">
          From date must not be after To date.
        </p>
      ) : null}
      {data !== null ? (
        <p className="usage-meta">
          Prices v{data.prices.version} ({data.prices.hash}) · checked {data.prices.newest_checked}
        </p>
      ) : null}
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {data === null ? (
        error ? null : (
          <div className="card">
            <p className="page-lead">Loading usage…</p>
          </div>
        )
      ) : (
        <>
          <TotalsSummaryCard summary={data.summary} />

          <div className="work-tabs" role="tablist" aria-label="Usage views">
            {(
              [
                ["sessions", "Sessions"],
                ["models", "Models & Providers"],
                ["time", "Daily / Weekly / Monthly (UTC)"],
                ["projects", "Projects & Keys"],
                ["apps", "Apps"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className="work-tab"
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === "sessions" ? (
            <div className="card">
              <h2>Sessions comparison</h2>
              <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
              {sortedSessions.length === 0 ? (
                <p className="page-lead">No session usage recorded yet.</p>
              ) : (
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("session")}
                          >
                            Session
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("key")}
                          >
                            Issue key
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("provider")}
                          >
                            Provider
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("input")}
                          >
                            Input
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("cache_read")}
                          >
                            Cache read
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("output")}
                          >
                            Output
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("total")}
                          >
                            Total
                          </button>
                        </th>
                        <th>
                          <button
                            type="button"
                            className="sort-btn"
                            onClick={() => toggleSort("cost")}
                          >
                            Cost
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedSessions.map((row) => {
                        const rowNote = unknownPriceNote(row);
                        return (
                          <tr
                            key={
                              row.session_id ??
                              `other-${row.source}-${row.provider}-${row.app ?? ""}`
                            }
                          >
                            <td>
                              {row.session_id ? (
                                <Link to={`/work/${encodeURIComponent(row.session_id)}`}>
                                  {row.session_id}
                                </Link>
                              ) : (
                                (row.app ?? "other devices")
                              )}
                            </td>
                            <td>{row.key ?? row.app ?? "other devices"}</td>
                            <td>{row.provider}</td>
                            <td>{formatTokens(row.input_tokens)}</td>
                            <td>{formatTokens(row.cache_read_tokens)}</td>
                            <td>{formatTokens(row.output_tokens + row.reasoning_tokens)}</td>
                            <td>{formatTokens(row.total_tokens)}</td>
                            <td>
                              {formatCostUsd(row.cost_usd)}
                              {rowNote ? (
                                <span className="usage-cell-note"> ({rowNote})</span>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}

          {tab === "models" ? (
            <>
              <div className="card">
                <h2>By provider</h2>
                <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
                {data.by_provider.length === 0 ? (
                  <p className="page-lead">No usage recorded yet.</p>
                ) : (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>Provider</th>
                          <th>Input</th>
                          <th>Cache read</th>
                          <th>Cache write</th>
                          <th>Output</th>
                          <th>Total</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.by_provider.map((row) => {
                          const rowNote = unknownPriceNote(row);
                          return (
                            <tr key={row.provider}>
                              <td>{row.provider}</td>
                              <td>{formatTokens(row.input_tokens)}</td>
                              <td>{formatTokens(row.cache_read_tokens)}</td>
                              <td>
                                {formatTokens(
                                  row.cache_write_5m_tokens + row.cache_write_1h_tokens,
                                )}
                              </td>
                              <td>{formatTokens(row.output_tokens + row.reasoning_tokens)}</td>
                              <td>{formatTokens(row.total_tokens)}</td>
                              <td>
                                {formatCostUsd(row.cost_usd)}
                                {rowNote ? (
                                  <span className="usage-cell-note"> ({rowNote})</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="card">
                <h2>By model</h2>
                <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
                {data.by_model.length === 0 ? (
                  <p className="page-lead">No model usage recorded yet.</p>
                ) : (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>Provider</th>
                          <th>Model</th>
                          <th>Input</th>
                          <th>Cache read</th>
                          <th>Output</th>
                          <th>Total</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.by_model.map((row) => {
                          const rowNote = unknownPriceNote(row);
                          return (
                            <tr key={`${row.provider}:${row.model}`}>
                              <td>{row.provider}</td>
                              <td>{row.model}</td>
                              <td>{formatTokens(row.input_tokens)}</td>
                              <td>{formatTokens(row.cache_read_tokens)}</td>
                              <td>{formatTokens(row.output_tokens + row.reasoning_tokens)}</td>
                              <td>{formatTokens(row.total_tokens)}</td>
                              <td>
                                {formatCostUsd(row.cost_usd)}
                                {rowNote ? (
                                  <span className="usage-cell-note"> ({rowNote})</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}

          {tab === "time" ? (
            <div className="card">
              <h2>Usage by {granularity} (UTC)</h2>
              <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
              <div className="theme-switch" role="group" aria-label="Time granularity">
                {(["day", "week", "month"] as const).map((unit) => (
                  <button
                    key={unit}
                    type="button"
                    className="theme-btn"
                    aria-pressed={granularity === unit}
                    onClick={() => setGranularity(unit)}
                  >
                    {unit === "day" ? "Day (UTC)" : unit === "week" ? "Week (UTC)" : "Month (UTC)"}
                  </button>
                ))}
              </div>
              {periodRows.length === 0 ? (
                <p className="page-lead">No usage recorded in this period.</p>
              ) : (
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>Period (UTC)</th>
                        <th>Input</th>
                        <th>Cache read</th>
                        <th>Output</th>
                        <th>Total</th>
                        <th>Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {periodRows.map((row) => {
                        const rowNote = unknownPriceNote(row);
                        return (
                          <tr key={row.period}>
                            <td>{row.period}</td>
                            <td>{formatTokens(row.input_tokens)}</td>
                            <td>{formatTokens(row.cache_read_tokens)}</td>
                            <td>{formatTokens(row.output_tokens + row.reasoning_tokens)}</td>
                            <td>{formatTokens(row.total_tokens)}</td>
                            <td>
                              {formatCostUsd(row.cost_usd)}
                              {rowNote ? (
                                <span className="usage-cell-note"> ({rowNote})</span>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}

          {tab === "apps" ? (
            <div className="card">
              <h2>By app</h2>
              {data.by_app.length === 0 ? (
                <p className="page-lead">No usage recorded yet.</p>
              ) : (
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>App</th>
                        <th>Total tokens</th>
                        <th>Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.by_app.map((row) => {
                        const rowNote = unknownPriceNote(row);
                        return (
                          <tr key={row.app ?? ""}>
                            <td>{row.app ?? "Untagged"}</td>
                            <td>{formatTokens(row.total_tokens)}</td>
                            <td>
                              {formatCostUsd(row.cost_usd)}
                              {rowNote ? (
                                <span className="usage-cell-note"> ({rowNote})</span>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}

          {tab === "projects" ? (
            <>
              <div className="card">
                <h2>By project</h2>
                <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
                {data.by_project.length === 0 ? (
                  <p className="page-lead">No project usage recorded yet.</p>
                ) : (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>Project</th>
                          <th>Total tokens</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.by_project.map((row) => {
                          const rowNote = unknownPriceNote(row);
                          return (
                            <tr key={row.project}>
                              <td>{row.project}</td>
                              <td>{formatTokens(row.total_tokens)}</td>
                              <td>
                                {formatCostUsd(row.cost_usd)}
                                {rowNote ? (
                                  <span className="usage-cell-note"> ({rowNote})</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="card">
                <h2>By issue key</h2>
                <p className="usage-section-note">{USAGE_ESTIMATE_NOTICE}</p>
                {data.by_key.length === 0 ? (
                  <p className="page-lead">No issue key usage recorded yet.</p>
                ) : (
                  <div className="usage-table-wrap">
                    <table className="usage-table">
                      <thead>
                        <tr>
                          <th>Issue key</th>
                          <th>Total tokens</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.by_key.map((row) => {
                          const rowNote = unknownPriceNote(row);
                          return (
                            <tr key={row.key ?? "__other_devices__"}>
                              <td>{row.label}</td>
                              <td>{formatTokens(row.total_tokens)}</td>
                              <td>
                                {formatCostUsd(row.cost_usd)}
                                {rowNote ? (
                                  <span className="usage-cell-note"> ({rowNote})</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
