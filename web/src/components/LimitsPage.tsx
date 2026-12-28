import {
  LIMIT_PROVIDERS,
  LIMIT_PROVIDER_NAMES,
  LIMIT_RULES,
  LIMIT_WINDOWS,
  type LimitAlertRequest,
  type LimitMonthlyValue,
  type LimitProvider,
  type LimitsResponse,
  type LimitWindow,
  type LimitWindowView,
  type UnattendedSettings,
} from "@holt/shared";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import "../styles/usage.css";
import {
  ApiResponseError,
  fetchLimits,
  saveLimit,
  UnauthorizedError,
  type LimitChange,
} from "../api.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { costOrUnknown, formatCostUsd, formatTokens, formatTokensShort } from "./UsagePage.js";
import { LoadError } from "./LoadError.js";
import { UsageNav } from "./UsageNav.js";

type UsageUnit = "dollars" | "tokens";
const formatPercent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const formatTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const when = (time: number) => formatTime.format(time);

const MINUTE = 60_000;
/** The order on the page. */
const PROVIDERS: readonly LimitProvider[] = ["claude", "codex", "gemini"];
const PROVIDER_SHORT: Record<LimitProvider, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};
const WINDOW_TEXT: Record<LimitWindow, string> = { "5h": "5 hours", "7d": "7 days" };
const limitName = ({ provider, window }: { provider: LimitProvider; window: LimitWindow }) =>
  `${PROVIDER_SHORT[provider]} ${WINDOW_TEXT[window]}`;
/** Where a reading came from: typed in, or imported from Codex logs on some machine. */
const sourceText = (source: string) =>
  source === "manual"
    ? "by hand"
    : `imported from ${source === "codex_log" || source === "gemini_usage" ? "mini PC" : source} logs`;
const unitName = (unit: UsageUnit) => (unit === "dollars" ? "cost" : "tokens");

/** A length of time in its two largest units, such as "2 h 10 min" or "3 days 4 h". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  const text = days === 1 ? "1 day" : `${days} days`;
  return hours % 24 === 0 ? text : `${text} ${hours % 24} h`;
}

function Moment({ time, children }: { time: number; children: ReactNode }) {
  return (
    <time dateTime={new Date(time).toISOString()} title={when(time)}>
      {children}
    </time>
  );
}

const ago = (time: number, now: number) =>
  now - time < MINUTE ? "just now" : `${duration(now - time)} ago`;

/** How a reading compares with the alert thresholds. */
function limitState(
  percent: number,
  settings: LimitAlertRequest | undefined,
): { level: "ok" | "warn" | "high"; text: string | null } {
  if (percent >= 100) return { level: "high", text: "Limit reached" };
  const second = settings?.second_threshold ?? null;
  if (second !== null && percent >= second) {
    return { level: "high", text: `Past your ${second}% alert` };
  }
  const threshold = settings?.threshold ?? LIMIT_RULES.defaultThreshold;
  return percent >= threshold
    ? { level: "warn", text: `Past your ${threshold}% alert` }
    : { level: "ok", text: null };
}

export function LimitTile({
  provider,
  window,
  view,
  settings,
  now,
  onAdd,
}: {
  provider: LimitProvider;
  window: LimitWindow;
  view: LimitWindowView | undefined;
  settings: LimitAlertRequest | undefined;
  now: number;
  onAdd: () => void;
}) {
  const heading = `limit-${provider}-${window}`;
  const latest = view?.latest ?? null;
  const title = (
    <h3 id={heading}>
      <span className="visually-hidden">{PROVIDER_SHORT[provider]}</span> {WINDOW_TEXT[window]}
    </h3>
  );
  if (view === undefined || latest === null) {
    const reset = view?.last_reset_at ?? null;
    return (
      <article className="limit-tile" aria-labelledby={heading} tabIndex={-1}>
        {title}
        <p className="limit-none">No reading</p>
        {reset !== null && (
          <p>
            Reset <Moment time={reset * 1_000}>{ago(reset * 1_000, now)}</Moment>, nothing read
            since.
          </p>
        )}
        {reset === null && (
          <p className="usage-note">
            {provider === "claude"
              ? "Claude Code limits are entered by hand."
              : provider === "gemini"
                ? "Gemini limits are entered by hand."
                : "None imported from Codex logs yet. You can enter one by hand."}
          </p>
        )}
        <button type="button" className="btn-secondary" onClick={onAdd}>
          Add a reading
        </button>
      </article>
    );
  }

  const used = latest.used_percent;
  const state = limitState(used, settings);
  const threshold = settings?.threshold ?? LIMIT_RULES.defaultThreshold;
  const second = settings?.second_threshold ?? null;
  const marks = second === null ? [threshold] : [threshold, second];
  // Alerts only trust a reading this fresh, so the page does not treat an older one as current.
  const stale = now - latest.observed_at > LIMIT_RULES.alertFreshForMs;
  return (
    <article
      className="limit-tile"
      data-level={state.level}
      data-stale={stale || undefined}
      aria-labelledby={heading}
      tabIndex={-1}
    >
      {title}
      <p className="limit-used">
        <strong>{formatPercent.format(used)}% used</strong>{" "}
        {used > 100 && <span>over 100%, as reported</span>}
        <span className="limit-mark usage-note">
          {marks.length === 1 ? "Warning mark at " : "Warning marks at "}
          {marks.map((mark) => `${mark}%`).join(" and ")}
        </span>
      </p>
      <svg className="limit-bar" aria-hidden="true">
        <rect className="limit-bar-used" width={`${Math.min(100, used)}%`} height="100%" />
        {marks.map((mark) => (
          <rect key={mark} className="limit-bar-alert" x={`${mark}%`} width="2" height="100%" />
        ))}
      </svg>
      {state.text !== null && (
        <p className="limit-status">
          <span aria-hidden="true">⚠ </span>
          {state.text}
        </p>
      )}
      <div className="limit-read">
        <div>
          <p>
            <Moment time={view.end}>
              {view.end <= now
                ? "Resetting now"
                : view.reset_inferred
                  ? `Resets in about ${duration(view.end - now)} (estimated)`
                  : `Resets in ${duration(view.end - now)}`}
            </Moment>
          </p>
          {view.runway_at !== null && used < 100 && (
            <p className="limit-runway">
              <Moment time={view.runway_at}>
                {view.runway_at <= now
                  ? "Likely used up by now"
                  : `Could run out in ${duration(view.runway_at - now)}`}
              </Moment>
            </p>
          )}
          <p className="usage-note">
            Read <Moment time={latest.observed_at}>{ago(latest.observed_at, now)}</Moment>
            {`, ${sourceText(latest.source)}`}
            {stale && <strong className="limit-stale">. May have changed since.</strong>}
          </p>
        </div>
        {latest.source === "manual" && (
          <button type="button" className="btn-secondary" onClick={onAdd}>
            Update
          </button>
        )}
      </div>
    </article>
  );
}

/**
 * How one window filled up: the provider's percentage above, Holt's logged
 * usage below, on the same time axis. Two charts, because the scales differ.
 */
export function BurnChart({ view, unit }: { view: LimitWindowView; unit: UsageUnit }) {
  const x = (time: number) => (time - view.start) / Math.max(1, view.end - view.start);
  const usage = view.cumulative_usage.flatMap((point) => {
    const value =
      unit === "tokens" ? point.tokens : view.usage.cost_usd === null ? null : point.cost_usd;
    return value === null ? [] : [{ time: point.ts, value }];
  });
  const readings = view.readings.map((point) => ({
    time: point.observed_at,
    value: point.used_percent,
  }));
  const maxPercent = readings.some(({ value }) => value > 100)
    ? LIMIT_RULES.observedPercentCap
    : 100;
  const maxUsage = Math.max(...usage.map(({ value }) => value), 0);
  const formatUsage = (value: number) =>
    unit === "tokens" ? formatTokensShort(value) : formatCostUsd(value);
  const { cost_usd: cost, tokens, unpriced } = view.usage;

  const plot = (
    points: { time: number; value: number }[],
    max: number,
    top: string,
    label: string,
    kind: string,
  ) => (
    <div className="limit-plot">
      <span className="limit-plot-top">{top}</span>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={label}>
        <polyline
          className={kind}
          points={points
            .map(({ time, value }) => `${x(time) * 100},${100 - (value / (max || 1)) * 100}`)
            .join(" ")}
        />
        {points.map(({ time, value }, index) => (
          // A line of no length with round ends: a dot that keeps its shape when stretched.
          <path
            key={index}
            className={`${kind} limit-point`}
            d={`M${x(time) * 100} ${100 - (value / (max || 1)) * 100}h0`}
          />
        ))}
      </svg>
    </div>
  );

  return (
    <figure className="limit-chart">
      <h3>{limitName(view)}</h3>
      <p className="usage-note">
        {costOrUnknown(cost)}, <span title={formatTokens(tokens)}>{formatTokensShort(tokens)}</span>{" "}
        tokens logged
        {unpriced > 0 && `, ${unpriced} ${unpriced === 1 ? "message" : "messages"} without a price`}
      </p>
      <p className="limit-plot-title">Limit used</p>
      {readings.length === 0 ? (
        <p className="usage-note">No readings in this window.</p>
      ) : (
        plot(
          readings,
          maxPercent,
          `${maxPercent}%`,
          `${limitName(view)}: limit used over time, ${readings.length} ${readings.length === 1 ? "reading" : "readings"}, last ${formatPercent.format(readings[readings.length - 1]!.value)}%`,
          "limit-percent-line",
        )
      )}
      <p className="limit-plot-title">{unit === "tokens" ? "Tokens logged" : "Cost logged"}</p>
      {usage.length === 0 ? (
        <p className="usage-note">
          {unit === "dollars" && cost === null ? "Cost unknown." : "No usage in this window."}
        </p>
      ) : (
        plot(
          usage,
          maxUsage,
          formatUsage(maxUsage),
          `${limitName(view)}: ${unitName(unit)} logged over time, ${formatUsage(maxUsage)} in total`,
          "limit-usage-line",
        )
      )}
      <figcaption>
        <time dateTime={new Date(view.start).toISOString()}>{when(view.start)}</time>
        <time dateTime={new Date(view.end).toISOString()}>{when(view.end)}</time>
      </figcaption>
    </figure>
  );
}

const MINI_PC_ONLY = "mini PC only";

/**
 * Whose logs Holt's usage numbers cover: the mini PC, and each device that
 * pushed its usage recently (#36). "mini PC only" until one has.
 */
export function coverageLabel(devices: LimitsResponse["devices"]): string {
  const recent = (devices ?? []).filter((device) => device.recent).map((device) => device.label);
  return recent.length === 0 ? MINI_PC_ONLY : `mini PC and ${recent.join(", ")}`;
}

/** What 1% of each limit is worth, from finished windows. */
export function OnePercent({ view }: { view: LimitWindowView }) {
  const { estimate } = view;
  const count = `${estimate.windows.length} finished ${estimate.windows.length === 1 ? "window" : "windows"}`;
  return (
    <section className="limit-item">
      <h3>{limitName(view)}</h3>
      {estimate.tokens === null && estimate.dollars === null ? (
        <p>Not enough data yet ({count}).</p>
      ) : (
        <>
          <p>
            1% is about{" "}
            <strong>
              {estimate.dollars === null
                ? "an unknown cost"
                : formatCostUsd(estimate.dollars.median)}
            </strong>
            {estimate.tokens !== null && (
              <>
                {" "}
                or{" "}
                <strong title={formatTokens(estimate.tokens.median)}>
                  {formatTokensShort(estimate.tokens.median)} tokens
                </strong>
              </>
            )}
          </p>
          <p className="usage-note">
            {estimate.confidence.charAt(0).toUpperCase() + estimate.confidence.slice(1)} confidence,{" "}
            {count}
            {estimate.dollars !== null &&
              `. Mostly ${formatCostUsd(estimate.dollars.q1)} to ${formatCostUsd(estimate.dollars.q3)}`}
            {estimate.tokens !== null &&
              `. Mostly ${formatTokensShort(estimate.tokens.q1)} to ${formatTokensShort(estimate.tokens.q3)} tokens`}
            {estimate.better_proxy !== null &&
              `. The ${estimate.better_proxy === "tokens" ? "token" : "cost"} figure is the steadier one`}
            .
          </p>
        </>
      )}
      {estimate.windows.length > 0 && (
        <details>
          <summary>Windows used</summary>
          <ul>
            {estimate.windows.map((window) => (
              <li key={window.resets_at}>
                Reset {when(window.resets_at * 1_000)}, {window.used_percent}% used
                {window.source === "manual" && ", entered by hand"}
                {!window.priced && ", tokens only"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function ModelComparison({ view }: { view: LimitWindowView }) {
  return (
    <section className="limit-item">
      <h3>{limitName(view)}</h3>
      {view.models.length === 0 ? (
        <p>No usage logged yet.</p>
      ) : (
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Cost</th>
              <th scope="col">Tokens</th>
            </tr>
          </thead>
          <tbody>
            {view.models.map((model) => (
              <tr key={model.model}>
                <th scope="row">
                  <span className="usage-name">{model.model}</span>
                  <span className="usage-note">
                    {model.windows} {model.windows === 1 ? "window" : "windows"}
                    {model.tokens === null && ", too few"}
                  </span>
                </th>
                <td>{formatCostUsd(model.cost_usd)}</td>
                <td title={model.tokens === null ? undefined : formatTokens(model.tokens)}>
                  {model.tokens === null ? "—" : formatTokensShort(model.tokens)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function MonthlyValue({ monthly }: { monthly: LimitsResponse["monthly"] }) {
  const ratio = (value: number | null) =>
    value === null ? "—" : `${formatPercent.format(value)}×`;
  const cells = (value: LimitMonthlyValue) => (
    <>
      <td data-label="Used so far">
        <span>
          {costOrUnknown(value.cost_usd)}
          {value.unpriced > 0 && (
            <span className="usage-note">
              plus {value.unpriced} {value.unpriced === 1 ? "message" : "messages"} with unknown
              price
            </span>
          )}
        </span>
      </td>
      <td data-label="Times the price">{ratio(value.ratio)}</td>
      {!monthly.projection_deferred && (
        <td data-label="By month end">
          <span>
            {costOrUnknown(value.projected_usd)}
            {value.projected_ratio !== null && (
              <span className="usage-note">{ratio(value.projected_ratio)} the price</span>
            )}
          </span>
        </td>
      )}
    </>
  );
  const month = new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(Date.parse(`${monthly.month}-01T00:00:00.000Z`));
  return (
    <section className="card">
      <h2>Is the plan worth it? {month}</h2>
      <p className="usage-note">
        What the same usage would cost at public API prices, next to what you pay.
      </p>
      <table className="usage-table usage-stack">
        <thead>
          <tr>
            <th scope="col">Plan</th>
            <th scope="col">Used so far</th>
            <th scope="col">Times the price</th>
            {!monthly.projection_deferred && <th scope="col">By month end</th>}
          </tr>
        </thead>
        <tbody>
          {monthly.providers.map((entry) => (
            <tr key={entry.provider}>
              <th scope="row">
                <span className="usage-name">{LIMIT_PROVIDER_NAMES[entry.provider]}</span>
                <span className="usage-note">
                  {entry.plan === null
                    ? "No plan price yet"
                    : `${entry.plan.name}, ${formatCostUsd(entry.plan_usd)} a month`}
                </span>
              </th>
              {cells(entry)}
            </tr>
          ))}
          <tr>
            <th scope="row">
              <span className="usage-name">Total</span>
              <span className="usage-note">
                {monthly.total.plan_usd === null
                  ? "Needs all plan prices"
                  : `${formatCostUsd(monthly.total.plan_usd)} a month`}
              </span>
            </th>
            {cells(monthly.total)}
          </tr>
        </tbody>
      </table>
      <p className="usage-note">
        {monthly.projection_deferred
          ? "The month-end figure appears after the first 24 hours of the month."
          : "The month-end figure assumes you keep using it at this rate."}
      </p>
    </section>
  );
}

type Save = (change: LimitChange) => Promise<{ saved: boolean }>;

function SettingsForm({
  save,
  change,
  button,
  children,
}: {
  save: Save;
  change: (data: FormData) => LimitChange;
  button: string;
  children: ReactNode;
}) {
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    void Promise.resolve()
      .then(() => save(change(form)))
      .then(
        ({ saved }) => {
          setError(false);
          setMessage(
            saved ? "Saved." : "The same reading was already saved in the last 10 minutes.",
          );
        },
        (failure: unknown) => {
          setError(true);
          setMessage(
            failure instanceof ApiResponseError
              ? (failure.detail ?? "Unable to save.")
              : "Unable to save.",
          );
        },
      )
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="usage-fields">
        {children}
        <button className="btn-primary" type="submit">
          {button}
        </button>
      </fieldset>
      {message && <p role={error ? "alert" : "status"}>{message}</p>}
    </form>
  );
}

function ProviderField({ initial }: { initial: LimitProvider }) {
  return (
    <label className="usage-field">
      Provider
      <select name="provider" defaultValue={initial}>
        {LIMIT_PROVIDERS.map((provider) => (
          <option key={provider} value={provider}>
            {LIMIT_PROVIDER_NAMES[provider]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Scrolls back up to one limit and puts the keyboard on it. */
function showLimit({ provider, window }: { provider: LimitProvider; window: LimitWindow }) {
  const tile = document.getElementById(`limit-${provider}-${window}`)?.closest("article");
  if (!tile) return;
  tile.scrollIntoView?.({ block: "center" });
  (tile.querySelector("button") ?? tile).focus({ preventScroll: true });
}

function ReadingForm({
  save,
  provider,
  window,
  focus,
}: {
  save: Save;
  provider: LimitProvider;
  window: LimitWindow;
  focus: boolean;
}) {
  // The way back: to the limit just saved, or to the one whose button opened this form.
  const [saved, setSaved] = useState<{ provider: LimitProvider; window: LimitWindow } | null>(null);
  const back = saved ?? (focus ? { provider, window } : null);
  const saveReading: Save = async (change) => {
    const result = await save(change);
    if (change.path === "snapshots") setSaved(change.input);
    return result;
  };
  return (
    <>
      <SettingsForm
        save={saveReading}
        button="Save reading"
        change={(form) => {
          const observed = String(form.get("observed"));
          const reset = String(form.get("reset"));
          return {
            path: "snapshots",
            input: {
              provider: form.get("provider") as LimitProvider,
              window: form.get("window") as LimitWindow,
              used_percent: Number(form.get("percent")),
              ...(observed ? { observed_at: new Date(observed).getTime() } : {}),
              ...(reset ? { resets_at: Math.floor(new Date(reset).getTime() / 1_000) } : {}),
            },
          };
        }}
      >
        <ProviderField initial={provider} />
        <label className="usage-field">
          Limit
          <select name="window" defaultValue={window}>
            {LIMIT_WINDOWS.map((name) => (
              <option key={name} value={name}>
                {WINDOW_TEXT[name]}
              </option>
            ))}
          </select>
        </label>
        <label className="usage-field">
          Used %
          <input
            name="percent"
            type="number"
            inputMode="decimal"
            min="0"
            max="100"
            step="any"
            required
            autoFocus={focus}
          />
        </label>
        <label className="usage-field">
          Resets at (best if you know it)
          <input name="reset" type="datetime-local" />
        </label>
        <label className="usage-field">
          Read at (empty means now)
          <input name="observed" type="datetime-local" />
        </label>
      </SettingsForm>
      {back !== null && (
        <button type="button" className="btn-secondary" onClick={() => showLimit(back)}>
          Back to {limitName(back)}
        </button>
      )}
      <p className="usage-note">
        Copy the percentage and reset time from your provider. Times are in your time zone.
      </p>
    </>
  );
}

function PlanForm({ save }: { save: Save }) {
  return (
    <SettingsForm
      save={save}
      button="Save plan"
      change={(form) => ({
        path: "plan",
        input: {
          provider: form.get("provider") as LimitProvider,
          name: String(form.get("name")),
          price_usd: Number(form.get("price")),
          effective_date: String(form.get("date")),
        },
      })}
    >
      <ProviderField initial="claude" />
      <label className="usage-field">
        Plan name
        <input name="name" maxLength={40} required />
      </label>
      <label className="usage-field">
        Price a month, in USD
        <input
          name="price"
          type="number"
          inputMode="decimal"
          min="0"
          max="100000"
          step="0.01"
          required
        />
      </label>
      <label className="usage-field">
        Starts on (UTC)
        <input
          name="date"
          type="date"
          defaultValue={new Date().toISOString().slice(0, 10)}
          required
        />
      </label>
    </SettingsForm>
  );
}

function AlertForm({ settings, save }: { settings: LimitAlertRequest; save: Save }) {
  const name = limitName(settings);
  return (
    <section className="limit-item" aria-label={`${name} alerts`}>
      <h3>{name}</h3>
      <SettingsForm
        save={save}
        button="Save alerts"
        change={(form) => ({
          path: "alerts",
          input: {
            provider: settings.provider,
            window: settings.window,
            threshold: Number(form.get("threshold")),
            second_threshold: form.get("second") === "" ? null : Number(form.get("second")),
          },
        })}
      >
        <label className="usage-field">
          Alert at %
          <input
            name="threshold"
            type="number"
            inputMode="numeric"
            min="1"
            max="99"
            defaultValue={settings.threshold}
            required
          />
        </label>
        <label className="usage-field">
          Again at % (optional)
          <input
            name="second"
            type="number"
            inputMode="numeric"
            min="1"
            max="99"
            defaultValue={settings.second_threshold ?? ""}
          />
        </label>
      </SettingsForm>
    </section>
  );
}

function UnattendedForm({ settings, save }: { settings: UnattendedSettings; save: Save }) {
  return (
    <SettingsForm
      save={save}
      button="Save"
      change={(form) => ({
        path: "unattended",
        input: {
          reserve_percent: Number(form.get("reserve")),
          alert_hours: Number(form.get("hours")),
        },
      })}
    >
      <label className="usage-field">
        Pause below % left
        <input
          name="reserve"
          type="number"
          inputMode="numeric"
          min="0"
          max="90"
          defaultValue={settings.reserve_percent}
          required
        />
      </label>
      <label className="usage-field">
        Alert me after hours
        <input
          name="hours"
          type="number"
          inputMode="numeric"
          min="1"
          max="24"
          defaultValue={settings.alert_hours}
          required
        />
      </label>
    </SettingsForm>
  );
}

function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="usage-disclosure">
      <summary>{title}</summary>
      <div>{children}</div>
    </details>
  );
}

export function LimitsPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<LimitsResponse | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState(false);
  const [unit, setUnit] = useState<UsageUnit>("dollars");
  const [revision, setRevision] = useState(0);
  const [readingOpen, setReadingOpen] = useState(false);
  // Which limit the reading form starts on. Each request is a new form.
  const [reading, setReading] = useState<{
    provider: LimitProvider;
    window: LimitWindow;
    request: number;
  }>({ provider: "claude", window: "5h", request: 0 });

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      // The countdowns move on even when a request fails.
      setNow(Date.now());
      void fetchLimits({ signal: controller.signal, onUnauthorized }).then(
        (body) => {
          if (controller.signal.aborted) return;
          setData(body);
          setError(false);
        },
        (failure: unknown) => {
          if (!controller.signal.aborted && !(failure instanceof UnauthorizedError)) setError(true);
        },
      );
    };
    load();
    const stopPoll = startVisibilityInterval(load, 30_000);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [onUnauthorized, revision]);

  const save: Save = async (change) => {
    const result = await saveLimit(change, { onUnauthorized });
    setRevision((last) => last + 1);
    return result;
  };
  const find = <T extends { provider: LimitProvider; window: LimitWindow }>(
    items: readonly T[],
    provider: LimitProvider,
    name: LimitWindow,
  ) => items.find((item) => item.provider === provider && item.window === name);
  const limits = PROVIDERS.flatMap((provider) =>
    LIMIT_WINDOWS.map((name) => ({ provider, window: name })),
  );
  const views = limits.flatMap(
    (limit) => find(data?.windows ?? [], limit.provider, limit.window) ?? [],
  );
  const settings = limits.flatMap(
    (limit) => find(data?.settings ?? [], limit.provider, limit.window) ?? [],
  );

  return (
    <section className="usage-page" aria-labelledby="limits-heading">
      <h1 id="limits-heading" className="page-title">
        Limits
      </h1>
      <UsageNav />
      {error && (
        <LoadError
          message={`Unable to load the limits${data === null ? "" : ". These are the last ones loaded"}.`}
          onRetry={() => setRevision((last) => last + 1)}
        />
      )}
      {data === null && !error && <p role="status">Loading limits…</p>}
      {data !== null && (
        <>
          {PROVIDERS.map((provider) => (
            <section
              key={provider}
              className="limit-provider"
              aria-labelledby={`limit-${provider}`}
            >
              <h2 id={`limit-${provider}`}>{LIMIT_PROVIDER_NAMES[provider]}</h2>
              <div className="limit-tiles">
                {LIMIT_WINDOWS.map((name) => (
                  <LimitTile
                    key={name}
                    provider={provider}
                    window={name}
                    view={find(data.windows, provider, name)}
                    settings={find(data.settings, provider, name)}
                    now={now}
                    onAdd={() => {
                      setReading((last) => ({ provider, window: name, request: last.request + 1 }));
                      setReadingOpen(true);
                    }}
                  />
                ))}
              </div>
            </section>
          ))}

          <MonthlyValue monthly={data.monthly} />

          <h2 className="usage-section-title">Where the limits go</h2>
          <p className="usage-note">
            Percentages cover your whole plan. Costs and tokens cover the{" "}
            {coverageLabel(data.devices)}.
          </p>
          <div className="usage-disclosures">
            <Disclosure title="Usage over time">
              <label className="usage-field">
                Show
                <select value={unit} onChange={(event) => setUnit(event.target.value as UsageUnit)}>
                  <option value="dollars">Cost at API prices</option>
                  <option value="tokens">Tokens, without cache reads</option>
                </select>
              </label>
              <div className="limit-items">
                {views.map((view) => (
                  <BurnChart key={`${view.provider}-${view.window}`} view={view} unit={unit} />
                ))}
              </div>
            </Disclosure>
            <Disclosure title="What 1% of a limit is worth">
              <p className="usage-note">
                Based on finished windows; tokens leave out cache reads, and usage Holt can’t see
                makes these too low.
              </p>
              <div className="limit-items">
                {views.map((view) => (
                  <OnePercent key={`${view.provider}-${view.window}`} view={view} />
                ))}
              </div>
            </Disclosure>
            <Disclosure title="Which model goes furthest">
              <p className="usage-note">
                How much a full limit gives when almost all of it goes to one model.
              </p>
              <div className="limit-items">
                {views.map((view) => (
                  <ModelComparison key={`${view.provider}-${view.window}`} view={view} />
                ))}
              </div>
            </Disclosure>
          </div>

          <h2 className="usage-section-title">Alerts, readings and prices</h2>
          <div className="usage-disclosures">
            <Disclosure title="Phone alerts">
              <p className="usage-note">
                The marks on the bars above are these levels. Phone messages are sent only if ntfy
                is set up on the mini PC, and only for a reading under 30 minutes old with a known
                reset time.
              </p>
              <div className="limit-items">
                {settings.map((item) => (
                  <AlertForm key={`${item.provider}-${item.window}`} settings={item} save={save} />
                ))}
              </div>
            </Disclosure>
            {data.unattended === undefined ? null : (
              <Disclosure title="Work while you are away">
                <p className="usage-note">
                  Chats go on when you leave them. They pause when less than this is left of a
                  limit. After the hours, your phone shows how far they are; without a recent
                  reading of the limit, they pause then.
                </p>
                <UnattendedForm settings={data.unattended} save={save} />
              </Disclosure>
            )}
            <details
              className="usage-disclosure"
              open={readingOpen}
              onToggle={(event) => setReadingOpen(event.currentTarget.open)}
            >
              <summary>Add a reading by hand</summary>
              <div>
                <ReadingForm
                  key={reading.request}
                  save={save}
                  provider={reading.provider}
                  window={reading.window}
                  focus={reading.request > 0}
                />
              </div>
            </details>
            <Disclosure title="Plan prices">
              <PlanForm save={save} />
            </Disclosure>
          </div>
        </>
      )}
    </section>
  );
}
