import {
  isActiveSessionStatus,
  LIMIT_PROVIDER_NAMES,
  type UsagePeriodRowDto,
  type UsageResponse,
  type UsageSessionRowDto,
  type UsageTotalsDto,
} from "@holt/shared";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Link } from "react-router-dom";
import { fetchUsage, UnauthorizedError, usageCsvUrl, type UsageFilterParams } from "../api.js";
import { LoadError } from "./LoadError.js";
import { UsageNav } from "./UsageNav.js";

const USAGE_POLL_MS = 5000;
const DAY_MS = 86_400_000;
/** Beyond this many days the bars are too thin to read, so the chart shows months. */
const MAX_CHART_DAYS = 92;
/** Rows shown before "Show all". */
const FIRST_ROWS = 10;

export interface UsagePageProps {
  onUnauthorized: () => void;
  loadUsage?: (params: UsageFilterParams, signal: AbortSignal) => Promise<UsageResponse>;
}

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** A count in short form, such as 29.4M. Put the exact number in a title beside it. */
export function formatTokensShort(count: number): string {
  return compact.format(count);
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

/** A cost on the Usage pages, where a missing price is spelled out. */
export function costOrUnknown(cost: number | null): string {
  return cost === null ? "unknown" : formatCostUsd(cost);
}

export function providerName(provider: string): string {
  return provider in LIMIT_PROVIDER_NAMES
    ? LIMIT_PROVIDER_NAMES[provider as keyof typeof LIMIT_PROVIDER_NAMES]
    : provider;
}

function unknownPriceNote(totals: Pick<UsageTotalsDto, "unknown_count">): string | null {
  if (totals.unknown_count <= 0) {
    return null;
  }
  const noun = totals.unknown_count === 1 ? "message" : "messages";
  return `plus ${totals.unknown_count} ${noun} with unknown price`;
}

// Every date on this page is a UTC day, as the server counts them.
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dateFormat = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
const shortDay = dateFormat({ month: "short", day: "numeric" });
const longDay = dateFormat({ month: "short", day: "numeric", year: "numeric" });
const shortMonth = dateFormat({ month: "short", year: "numeric" });

type Period = "7d" | "30d" | "month" | "all" | "custom";
const PERIODS: readonly (readonly [Period, string])[] = [
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["month", "This month"],
  ["all", "All"],
  ["custom", "Custom"],
];

/** The from/to dates a period asks the server for. "To" stays open unless the owner sets it. */
export function periodParams(
  period: Period,
  custom: UsageFilterParams,
  now: number,
): UsageFilterParams {
  switch (period) {
    case "7d":
      return { from: utcDay(now - 6 * DAY_MS) };
    case "30d":
      return { from: utcDay(now - 29 * DAY_MS) };
    case "month":
      return { from: `${utcDay(now).slice(0, 7)}-01` };
    case "all":
      return {};
    case "custom":
      return custom;
  }
}

/** A year still being typed arrives as 0002 or 0202, so it is not a date yet. */
const isTypedDate = (value: string) => value === "" || value >= "2000-01-01";

interface ChartBar {
  period: string;
  label: string;
  tick: string;
  row: UsagePeriodRowDto | undefined;
}

/** One bar for each day of the range, or each month of a long one, with the empty ones kept. */
export function chartBars(
  data: Pick<UsageResponse, "by_day" | "by_month">,
  params: UsageFilterParams,
  now: number,
): { unit: "day" | "month"; bars: ChartBar[] } {
  const today = utcDay(now);
  const used = data.by_day.map((row) => row.period).sort();
  const first = params.from ?? used[0];
  const last = params.to !== undefined && params.to < today ? params.to : today;
  if (first === undefined || used.length === 0 || first > last) return { unit: "day", bars: [] };

  const days = (dayMs(last) - dayMs(first)) / DAY_MS + 1;
  if (days <= MAX_CHART_DAYS) {
    const rows = new Map(data.by_day.map((row) => [row.period, row]));
    return {
      unit: "day",
      bars: Array.from({ length: days }, (_, index) => {
        const time = dayMs(first) + index * DAY_MS;
        const period = utcDay(time);
        return {
          period,
          label: longDay.format(time),
          // With a label under every bar, the month is only needed once.
          tick:
            days <= 7 && index > 0 && !period.endsWith("-01")
              ? String(Number(period.slice(8)))
              : shortDay.format(time),
          row: rows.get(period),
        };
      }),
    };
  }

  const rows = new Map(data.by_month.map((row) => [row.period, row]));
  // A long range can start years before the first usage.
  const start = first > used[0]! ? first : used[0]!;
  const bars: ChartBar[] = [];
  for (
    let time = dayMs(`${start.slice(0, 7)}-01`);
    time <= dayMs(last);
    time = Date.UTC(new Date(time).getUTCFullYear(), new Date(time).getUTCMonth() + 1, 1)
  ) {
    const period = utcDay(time).slice(0, 7);
    const label = shortMonth.format(time);
    bars.push({ period, label, tick: label, row: rows.get(period) });
  }
  return { unit: "month", bars };
}

/** The top of the scale: twice a round step, so the middle line has a round value too. */
export function scaleMax(highest: number): number {
  if (highest <= 0) return 1;
  const half = highest / 2;
  const unit = 10 ** Math.floor(Math.log10(half));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((nice) => nice >= half / unit - 1e-9)!;
  // Drop the float noise of a decimal step, such as 0.30000000000000004.
  return Number((2 * step * unit).toPrecision(12));
}

const scaleLabel = (value: number) =>
  `$${value.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 20,
  })}`;

const CHART_KEYS: Record<string, (index: number, last: number) => number> = {
  ArrowLeft: (index) => index - 1,
  ArrowDown: (index) => index - 1,
  ArrowRight: (index) => index + 1,
  ArrowUp: (index) => index + 1,
  Home: () => 0,
  End: (_, last) => last,
};

function CostChart({ unit, bars }: ReturnType<typeof chartBars>) {
  const [picked, setPicked] = useState<string | null>(null);
  // Said aloud after a button press. The chart itself announces its own keys.
  const [announced, setAnnounced] = useState("");
  const highest = bars.reduce<ChartBar | undefined>(
    (best, bar) => ((bar.row?.cost_usd ?? -1) > (best?.row?.cost_usd ?? -1) ? bar : best),
    undefined,
  );
  if (bars.length === 0) return null;

  const max = scaleMax(highest?.row?.cost_usd ?? 0);
  const used = bars.filter((bar) => bar.row !== undefined).length;
  const width = 0.8 * Math.min(1, bars.length / 7);
  const shownIndex = bars.findIndex((bar) => bar.period === picked);
  const shown = bars[shownIndex];
  const last = bars.length - 1;
  // With nothing picked, the latest bar is where exploring starts.
  const current = shown === undefined ? last : shownIndex;
  const describe = (bar: ChartBar) => {
    if (bar.row === undefined) return `${bar.label}: no usage`;
    const unpriced = bar.row.cost_usd === null ? null : unknownPriceNote(bar.row);
    return `${bar.label}: ${costOrUnknown(bar.row.cost_usd)}${unpriced === null ? "" : ` (${unpriced})`}, ${formatTokensShort(bar.row.total_tokens)} tokens`;
  };
  const summary =
    highest === undefined
      ? `No ${unit} with a known cost`
      : `Highest ${unit}: ${highest.label}, ${costOrUnknown(highest.row?.cost_usd ?? null)}`;
  const ticks =
    bars.length <= 7
      ? bars
      : [bars[0]!, bars[Math.floor((bars.length - 1) / 2)]!, bars[bars.length - 1]!];

  const moveChart = (event: KeyboardEvent<SVGSVGElement>) => {
    const move = CHART_KEYS[event.key];
    if (move === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    setPicked(bars[Math.max(0, Math.min(last, move(current, last)))]!.period);
    setAnnounced("");
  };
  // The buttons step from the date printed in the caption, initially the peak.
  const stepFrom = shown ? shownIndex : highest ? bars.indexOf(highest) : last;
  const step = (by: -1 | 1) => {
    const next = stepFrom + by;
    if (next < 0 || next > last) return;
    setPicked(bars[next]!.period);
    setAnnounced(describe(bars[next]!));
  };

  return (
    <figure className="usage-chart">
      <h2>Cost per {unit}</h2>
      <div className="usage-chart-plot">
        <span className="usage-chart-max">{scaleLabel(max)}</span>
        <span className="usage-chart-mid">{scaleLabel(max / 2)}</span>
        <span className="usage-chart-min">$0</span>
        <svg
          viewBox={`0 0 ${bars.length} 100`}
          preserveAspectRatio="none"
          role="slider"
          tabIndex={0}
          aria-label={`Cost per ${unit}, ${bars[0]!.label} to ${bars[last]!.label}. ${summary}. Usage on ${used} of ${bars.length} ${unit}s.`}
          aria-valuemin={1}
          aria-valuemax={bars.length}
          aria-valuenow={current + 1}
          aria-valuetext={describe(bars[current]!)}
          onKeyDown={moveChart}
          onFocus={() => {
            if (shown === undefined) setPicked(bars[last]!.period);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") setPicked(null);
          }}
        >
          <line className="usage-chart-grid" x1="0" x2={bars.length} y1="50" y2="50" />
          {bars.map((bar, index) => {
            const height = ((bar.row?.cost_usd ?? 0) / max) * 100;
            return (
              <g
                key={bar.period}
                data-picked={bar.period === picked || undefined}
                onPointerEnter={() => setPicked(bar.period)}
                onClick={() => setPicked(bar.period)}
              >
                <rect className="usage-chart-hit" x={index} y="0" width="1" height="100" />
                {height > 0 && (
                  <rect
                    className="usage-chart-bar"
                    x={index + (1 - width) / 2}
                    y={100 - height}
                    width={width}
                    height={height}
                  />
                )}
              </g>
            );
          })}
        </svg>
        <div className="usage-chart-ticks" data-every={bars.length <= 7} aria-hidden="true">
          {ticks.map((bar) => (
            <span key={bar.period}>{bar.tick}</span>
          ))}
        </div>
      </div>
      <figcaption className="usage-chart-readout">
        <span className="usage-chart-value">{shown === undefined ? summary : describe(shown)}</span>
        {last > 0 && (
          <div className="usage-chart-steps">
            <button
              type="button"
              className="btn-secondary"
              aria-label={`Previous ${unit}`}
              aria-disabled={stepFrom === 0}
              onClick={() => step(-1)}
            >
              ‹
            </button>
            <button
              type="button"
              className="btn-secondary"
              aria-label={`Next ${unit}`}
              aria-disabled={stepFrom === last}
              onClick={() => step(1)}
            >
              ›
            </button>
          </div>
        )}
        <span className="visually-hidden" aria-live="polite">
          {announced}
        </span>
      </figcaption>
    </figure>
  );
}

type View = "sessions" | "models" | "projects" | "days" | "apps";
const VIEWS: readonly (readonly [View, string])[] = [
  ["sessions", "Sessions"],
  ["models", "Models"],
  ["projects", "Projects"],
  ["days", "Days"],
  ["apps", "Apps"],
];
const VIEW_COLUMN: Record<View, string> = {
  sessions: "Session",
  models: "Model",
  projects: "Project",
  days: "Day (UTC)",
  apps: "App",
};
const VIEW_CSV: Record<View, string> = {
  sessions: "events",
  models: "model",
  projects: "key",
  days: "day",
  apps: "app",
};

interface BreakdownRow {
  id: string;
  name: ReactNode;
  note?: string;
  totals: UsageTotalsDto;
}

function sessionRow(row: UsageSessionRowDto): BreakdownRow {
  const provider = providerName(row.provider);
  if (row.session_id === null) {
    // Usage outside any session: an app's own calls, or another device's logs.
    const onBox = row.source === "box";
    return {
      id: `other:${row.source}:${row.provider}:${row.app ?? ""}`,
      name: row.app ?? (onBox ? "Other work on the mini PC" : row.source),
      note: [row.app !== null ? "app" : onBox ? "not in a chat" : "other device", provider].join(
        " · ",
      ),
      totals: row,
    };
  }
  const started = row.started_at === null ? null : shortDay.format(Date.parse(row.started_at));
  const running = row.status !== null && isActiveSessionStatus(row.status as never);
  return {
    id: row.session_id,
    name: (
      <Link to={`/work/${encodeURIComponent(row.session_id)}`}>
        {row.title ?? row.key ?? row.app ?? "Session without an issue"}
      </Link>
    ),
    note: [provider, started, running ? "active now" : null].filter(Boolean).join(" · "),
    totals: row,
  };
}

const NO_LABEL = "other devices";

function breakdownRows(data: UsageResponse, view: View): BreakdownRow[] {
  const rows: BreakdownRow[] = (() => {
    switch (view) {
      case "sessions":
        return data.by_session.map(sessionRow);
      case "models":
        return data.by_model.map((row) => ({
          id: `${row.provider}:${row.model}`,
          name: row.model,
          note: providerName(row.provider),
          totals: row,
        }));
      case "projects":
        return data.by_project.map((row) => ({
          id: row.project,
          name: row.project === NO_LABEL ? "Other devices" : row.project,
          totals: row,
        }));
      case "days":
        return data.by_day.map((row) => ({
          id: row.period,
          name: <time dateTime={row.period}>{longDay.format(dayMs(row.period))}</time>,
          totals: row,
        }));
      case "apps":
        return data.by_app.map((row) => ({
          id: row.app ?? "",
          name: row.app ?? "Not from an app",
          totals: row,
        }));
    }
  })();
  // An unknown cost goes last: it is not the same as $0.
  return rows.sort(
    (a, b) =>
      (b.totals.cost_usd ?? -1) - (a.totals.cost_usd ?? -1) ||
      b.totals.total_tokens - a.totals.total_tokens,
  );
}

function TokenDetail({ totals }: { totals: UsageTotalsDto }) {
  return (
    <dl className="usage-detail">
      {(
        [
          ["Input", totals.input_tokens],
          ["Output", totals.output_tokens + totals.reasoning_tokens],
          ["Cache read", totals.cache_read_tokens],
          ["Cache write", totals.cache_write_5m_tokens + totals.cache_write_1h_tokens],
        ] as const
      ).map(([label, count]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{formatTokens(count)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Breakdown({
  data,
  view,
  onView,
}: {
  data: UsageResponse;
  view: View;
  onView: (view: View) => void;
}) {
  const [detail, setDetail] = useState(false);
  const [all, setAll] = useState(false);
  const rows = useMemo(() => breakdownRows(data, view), [data, view]);
  const visible = all ? rows : rows.slice(0, FIRST_ROWS);
  const total = data.summary.cost_usd ?? 0;

  const pick = (next: View) => {
    setAll(false);
    onView(next);
  };
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const index = VIEWS.findIndex(([id]) => id === view);
    const next = VIEWS[(index + step + VIEWS.length) % VIEWS.length]![0];
    pick(next);
    document.getElementById(`usage-tab-${next}`)?.focus();
  };

  return (
    <div className="card">
      <h2>What it went on</h2>
      <div className="usage-segments" role="tablist" aria-label="Group by" onKeyDown={moveTab}>
        {VIEWS.map(([id, label]) => (
          <button
            key={id}
            id={`usage-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={view === id}
            aria-controls="usage-breakdown"
            tabIndex={view === id ? 0 : -1}
            onClick={() => pick(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div id="usage-breakdown" role="tabpanel" aria-labelledby={`usage-tab-${view}`}>
        {view === "models" && data.by_provider.length > 1 && (
          <p className="usage-note">
            {data.by_provider
              .map((row) => `${providerName(row.provider)} ${costOrUnknown(row.cost_usd)}`)
              .join(" · ")}
          </p>
        )}
        {rows.length === 0 ? (
          <p className="usage-empty">No usage in this period.</p>
        ) : (
          <>
            <table className="usage-table usage-breakdown">
              <thead>
                <tr>
                  <th scope="col">{VIEW_COLUMN[view]}</th>
                  <th scope="col">Cost</th>
                  <th scope="col">Tokens</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(({ id, name, note, totals }) => {
                  const share = total > 0 ? (totals.cost_usd ?? 0) / total : 0;
                  const unknown = totals.cost_usd === null ? null : unknownPriceNote(totals);
                  return (
                    <Fragment key={id}>
                      <tr>
                        <th scope="row">
                          <div className="usage-row">
                            <span className="usage-name">{name}</span>
                            {note !== undefined && <span className="usage-note">{note}</span>}
                            <svg className="usage-share" aria-hidden="true">
                              <rect width={`${Math.min(100, share * 100)}%`} height="100%" />
                            </svg>
                          </div>
                        </th>
                        <td>
                          <strong>{costOrUnknown(totals.cost_usd)}</strong>
                          {unknown !== null && <span className="usage-note">{unknown}</span>}
                        </td>
                        <td title={formatTokens(totals.total_tokens)}>
                          {formatTokensShort(totals.total_tokens)}
                        </td>
                      </tr>
                      {detail && (
                        <tr className="usage-detail-row">
                          <td colSpan={3}>
                            <TokenDetail totals={totals} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            <div className="usage-actions">
              {rows.length > FIRST_ROWS && (
                <button type="button" className="btn-secondary" onClick={() => setAll(!all)}>
                  {all ? `Show top ${FIRST_ROWS}` : `Show all ${rows.length}`}
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={() => setDetail(!detail)}>
                {detail ? "Hide token detail" : "Show token detail"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function rangeText({ from, to }: UsageFilterParams): string {
  const day = (value: string) => longDay.format(dayMs(value));
  if (from !== undefined && to !== undefined) {
    return from === to ? day(from) : `${day(from)} to ${day(to)}`;
  }
  if (from !== undefined) return `${day(from)} to today`;
  return to !== undefined ? `Up to ${day(to)}` : "All recorded usage";
}

export function UsagePage({ onUnauthorized, loadUsage }: UsagePageProps) {
  // The answer keeps the range it was asked for, so a slow reload never shows
  // one period's cost under another period's dates.
  const [loaded, setLoaded] = useState<{ data: UsageResponse; params: UsageFilterParams } | null>(
    null,
  );
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>("sessions");
  const [period, setPeriod] = useState<Period>("30d");
  const [inputs, setInputs] = useState({ from: "", to: "" });
  const [custom, setCustom] = useState<UsageFilterParams>({});

  // Dates, not a time: the same strings until the UTC day changes.
  const { from, to } = periodParams(period, custom, Date.now());
  const params = useMemo<UsageFilterParams>(
    () => ({ ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }),
    [from, to],
  );

  const backwards = inputs.from !== "" && inputs.to !== "" && inputs.from > inputs.to;
  const changeInputs = (next: { from: string; to: string }) => {
    setInputs(next);
    if (!isTypedDate(next.from) || !isTypedDate(next.to)) return;
    if (next.from !== "" && next.to !== "" && next.from > next.to) return;
    setCustom({
      ...(next.from === "" ? {} : { from: next.from }),
      ...(next.to === "" ? {} : { to: next.to }),
    });
  };
  const pickPeriod = (next: Period) => {
    // Custom starts from the dates on screen, to adjust instead of retype.
    if (next === "custom" && period !== "custom") {
      changeInputs({ from: from ?? "", to: from === undefined ? "" : utcDay(Date.now()) });
    }
    setPeriod(next);
  };

  const load = useCallback(
    (signal: AbortSignal) => {
      const runner =
        loadUsage ??
        ((filter: UsageFilterParams, sig: AbortSignal) => fetchUsage(filter, { signal: sig }));
      void runner(params, signal).then(
        (data) => {
          if (!signal.aborted) {
            setLoaded({ data, params });
            setError("");
          }
        },
        (err: unknown) => {
          if (signal.aborted) return;
          if (err instanceof UnauthorizedError) {
            onUnauthorized();
            return;
          }
          setError("Unable to load usage.");
        },
      );
    },
    [params, loadUsage, onUnauthorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load, attempt]);

  const data = loaded?.data ?? null;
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

  const unknown = data === null ? null : unknownPriceNote(data.summary);
  const skipped = data === null ? 0 : data.skipped.unparsed + data.skipped.unknown_shape;

  return (
    <section className="usage-page" aria-labelledby="usage-heading">
      <h1 id="usage-heading" className="page-title">
        Usage
      </h1>
      <UsageNav />

      <div className="usage-segments" role="group" aria-label="Period">
        {PERIODS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={period === id}
            onClick={() => pickPeriod(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {period === "custom" && (
        <div className="usage-fields">
          <label className="usage-field">
            From
            <input
              type="date"
              value={inputs.from}
              onChange={(event) => changeInputs({ ...inputs, from: event.target.value })}
            />
          </label>
          <label className="usage-field">
            To
            <input
              type="date"
              value={inputs.to}
              onChange={(event) => changeInputs({ ...inputs, to: event.target.value })}
            />
          </label>
        </div>
      )}
      {period === "custom" && backwards && (
        <p className="error-text" role="alert">
          The From date is after the To date.
        </p>
      )}
      {error !== "" && (
        <LoadError message={error} onRetry={() => setAttempt((value) => value + 1)} />
      )}

      {loaded === null ? (
        error === "" && <p role="status">Loading usage…</p>
      ) : (
        <div className="usage-results" aria-busy={loaded.params !== params}>
          <div className="card">
            <p className="usage-range">{rangeText(loaded.params)} (UTC)</p>
            <p className="usage-headline">
              <strong data-testid="usage-total-cost">
                {costOrUnknown(loaded.data.summary.cost_usd)}
              </strong>{" "}
              <span
                data-testid="usage-total-tokens"
                title={`${formatTokens(loaded.data.summary.total_tokens)} tokens`}
              >
                {formatTokensShort(loaded.data.summary.total_tokens)} tokens
              </span>
            </p>
            {unknown !== null && (
              <p className="usage-warning" role="status">
                {unknown}
              </p>
            )}
            <p className="usage-note" role="note">
              An estimate at public API prices, not your bill.
            </p>
            {loaded.data.prices.stale && (
              <p className="usage-warning" role="alert">
                Prices were last checked on{" "}
                {loaded.data.prices.oldest_checked ?? loaded.data.prices.newest_checked}, more than
                90 days ago. Costs may be wrong.
              </p>
            )}
            {skipped > 0 && (
              <p className="usage-warning" role="status">
                {formatTokens(skipped)} log {skipped === 1 ? "line" : "lines"} could not be read, so
                totals may be low.
              </p>
            )}
            <CostChart {...chartBars(loaded.data, loaded.params, Date.now())} />
          </div>
          <Breakdown data={loaded.data} view={view} onView={setView} />
          <footer className="usage-footer">
            <span>
              Prices checked {loaded.data.prices.newest_checked} (version{" "}
              {loaded.data.prices.version})
            </span>
            <a
              href={usageCsvUrl({ ...loaded.params, group: VIEW_CSV[view] })}
              download="holt-usage.csv"
            >
              Download CSV
            </a>
          </footer>
        </div>
      )}
    </section>
  );
}
