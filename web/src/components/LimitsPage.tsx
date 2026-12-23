import {
  LIMIT_PROVIDERS,
  LIMIT_PROVIDER_NAMES,
  LIMIT_RULES,
  LIMIT_WINDOWS,
  type LimitAlertRequest,
  type LimitEstimate,
  type LimitMonthlyValue,
  type LimitProvider,
  type LimitsResponse,
  type LimitWindow,
  type LimitWindowView,
} from "@holt/shared";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ApiResponseError,
  fetchLimits,
  saveLimit,
  UnauthorizedError,
  type LimitChange,
} from "../api.js";
import { formatCostUsd, formatTokens } from "./UsagePage.js";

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
const windowName = (window: LimitWindow) => (window === "5h" ? "5-hour window" : "7-day window");
const metricName = (unit: UsageUnit) =>
  unit === "dollars" ? "API-equivalent USD" : "Tokens excluding cache reads";

function BurnChart({ view, unit }: { view: LimitWindowView; unit: UsageUnit }) {
  const x = (time: number) => 38 + ((time - view.start) * 444) / Math.max(1, view.end - view.start);
  const y = (value: number, max: number) => 124 - (value * 108) / max;
  const usagePoints = view.cumulative_usage.flatMap((point) => {
    const value =
      unit === "tokens" ? point.tokens : view.usage.cost_usd === null ? null : point.cost_usd;
    return value === null ? [] : [{ ts: point.ts, value }];
  });
  const maxUsage = Math.max(...usagePoints.map(({ value }) => value), 0) || 1;
  const maxPercent = view.readings.some(({ used_percent }) => used_percent > 100)
    ? LIMIT_RULES.observedPercentCap
    : 100;
  const usagePath = usagePoints.map(({ ts, value }) => `${x(ts)},${y(value, maxUsage)}`).join(" ");
  const percentPath = view.readings
    .map(({ observed_at, used_percent }) => `${x(observed_at)},${y(used_percent, maxPercent)}`)
    .join(" ");
  return (
    <figure className="limit-chart">
      <svg
        viewBox="0 0 520 142"
        role="img"
        aria-label={`${windowName(view.window)} burn-up in ${metricName(unit)}`}
      >
        {[16, 70, 124].map((tick) => (
          <line key={tick} className="limit-gridline" x1="38" x2="482" y1={tick} y2={tick} />
        ))}
        <text className="limit-usage-axis" x="485" y="21">
          {new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(
            maxUsage,
          )}
        </text>
        <text className="limit-usage-axis" x="485" y="128">
          0
        </text>
        {view.readings.length > 0 && (
          <>
            <text className="limit-percent-axis" x="0" y={y(100, maxPercent) + 4}>
              100%
            </text>
            <text className="limit-percent-axis" x="15" y="128">
              0%
            </text>
            <polyline className="limit-percent-line" points={percentPath} />
            {view.readings.map((point, index) => (
              <circle
                key={index}
                className={point.source === "manual" ? "limit-manual-point" : "limit-percent-point"}
                cx={x(point.observed_at)}
                cy={y(point.used_percent, maxPercent)}
                r={point.source === "manual" ? 4 : 2.5}
              >
                <title>{`${when(point.observed_at)} · ${point.used_percent}%${point.source === "manual" ? " · manual" : ""}`}</title>
              </circle>
            ))}
          </>
        )}
        <polyline className="limit-usage-line" points={usagePath} />
      </svg>
      <figcaption>
        <div className="limit-axis-times">
          <time dateTime={new Date(view.start).toISOString()}>{when(view.start)}</time>
          <time dateTime={new Date(view.end).toISOString()}>{when(view.end)}</time>
        </div>
        <div className="limit-legend">
          {view.latest !== null && (
            <span className="limit-percent-axis">● Provider percentage</span>
          )}
          {view.readings.some((point) => point.source === "manual") && (
            <span className="limit-percent-axis">○ Manual reading</span>
          )}
          <span className="limit-usage-axis">● Cumulative {metricName(unit)}</span>
        </div>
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

function OnePercentEstimate({
  estimate,
  coverage = MINI_PC_ONLY,
}: {
  estimate: LimitEstimate;
  coverage?: string;
}) {
  return (
    <section className="limit-subsection">
      <h4>Usage per 1% of the cap</h4>
      {estimate.tokens === null && estimate.dollars === null ? (
        <p>
          Not enough data. {estimate.windows.length} qualifying windows · {coverage}
        </p>
      ) : (
        <>
          <p>
            {estimate.confidence} confidence · {estimate.windows.length} qualifying windows ·{" "}
            {coverage}
          </p>
          {estimate.tokens !== null && (
            <p>
              {formatTokens(estimate.tokens.median)} tokens · IQR {formatTokens(estimate.tokens.q1)}
              –{formatTokens(estimate.tokens.q3)} · {estimate.tokens.samples} windows
              {estimate.better_proxy === "tokens" && " · better proxy"}
            </p>
          )}
          {estimate.dollars !== null ? (
            <p>
              {formatCostUsd(estimate.dollars.median)} API-equivalent · IQR{" "}
              {formatCostUsd(estimate.dollars.q1)}–{formatCostUsd(estimate.dollars.q3)} ·{" "}
              {estimate.dollars.samples} windows
              {estimate.better_proxy === "dollars" && " · better proxy"}
            </p>
          ) : (
            <p>Not enough fully priced windows for a dollar estimate.</p>
          )}
        </>
      )}
      <p className="usage-section-note">
        Median of completed windows with a final reading of at least {LIMIT_RULES.minFinalPercent}%
        within {LIMIT_RULES.maxUsageGapMs / 60_000} minutes after the last logged usage. The
        estimate divides each window’s usage by its final percentage. Unlogged activity can raise
        the provider percentage without adding tokens here.
      </p>
      {estimate.windows.length > 0 && (
        <details>
          <summary>Windows in the estimate</summary>
          <ul>
            {estimate.windows.map((window) => (
              <li key={window.resets_at}>
                Reset {when(window.resets_at * 1_000)} · {window.used_percent}%
                {window.source === "manual" && " · manual"}
                {!window.priced && " · tokens only"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function LimitWindowCard({
  view,
  unit,
  children,
  coverage = MINI_PC_ONLY,
}: {
  view: LimitWindowView;
  unit: UsageUnit;
  children?: ReactNode;
  coverage?: string;
}) {
  const { latest, usage } = view;
  const heading = `limit-${view.provider}-${view.window}`;
  return (
    <article className="limit-card" aria-labelledby={heading}>
      <h3 id={heading}>{windowName(view.window)}</h3>
      {latest !== null ? (
        <>
          <p className="limit-reading">
            {formatPercent.format(latest.used_percent)}% used
            {latest.source === "manual" && " · manual"}
            {latest.used_percent > 100 && " · over 100% as reported"}
          </p>
          <p className="usage-meta">
            Read {when(latest.observed_at)} · {view.reset_inferred ? "Estimated reset" : "Resets"}{" "}
            {when(view.end)}
          </p>
          {view.runway_at !== null && (
            <p>
              {latest.used_percent >= 100 ? "Cap reached at" : "Projected cap at"}{" "}
              {when(view.runway_at)}
            </p>
          )}
        </>
      ) : (
        <p className="limit-reading">
          {view.last_reset_at === null
            ? "No percentage available"
            : `Window reset at ${when(view.last_reset_at * 1_000)}, no data since`}
        </p>
      )}
      <p className="usage-meta">
        {latest === null && `Rolling ${view.window} · `}
        {formatTokens(usage.tokens)} tokens excluding cache reads ·{" "}
        {formatTokens(usage.cache_read_tokens)} cache reads
        {" · "}
        {formatCostUsd(usage.cost_usd)} API-equivalent
        {usage.unpriced > 0 && ` · ${usage.unpriced} unpriced messages`}
        {` · ${coverage}`}
      </p>
      <BurnChart view={view} unit={unit} />
      <OnePercentEstimate estimate={view.estimate} coverage={coverage} />
      <section className="limit-subsection">
        <h4>Which model goes furthest</h4>
        <p className="usage-section-note">
          {coverage.charAt(0).toUpperCase() + coverage.slice(1)}. Median usage scaled to 100% in
          windows where the model accounted for at least {LIMIT_RULES.modelShare * 100}% of the
          API-equivalent dollars.
        </p>
        {view.models.length === 0 ? (
          <p>No models with logged usage.</p>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col">Windows</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">API-equivalent</th>
                </tr>
              </thead>
              <tbody>
                {view.models.map((model) => (
                  <tr
                    key={model.model}
                    className={model.tokens === null ? "limit-too-few" : undefined}
                  >
                    <th scope="row">{model.model}</th>
                    <td>
                      {model.windows}
                      {model.tokens === null && " · too few"}
                    </td>
                    <td>{model.tokens === null ? "—" : formatTokens(model.tokens)}</td>
                    <td>{formatCostUsd(model.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {children}
    </article>
  );
}

function MonthlyValue({
  monthly,
  coverage,
}: {
  monthly: LimitsResponse["monthly"];
  coverage: string;
}) {
  const ratio = (value: number | null) =>
    value === null ? "—" : `${formatPercent.format(value)}×`;
  const cells = (value: LimitMonthlyValue) => (
    <>
      <td>{formatCostUsd(value.cost_usd)}</td>
      <td>{value.unpriced}</td>
      <td>{ratio(value.ratio)}</td>
      {!monthly.projection_deferred && (
        <>
          <td>{formatCostUsd(value.projected_usd)}</td>
          <td>{ratio(value.projected_ratio)}</td>
        </>
      )}
    </>
  );
  return (
    <section className="limit-card">
      <h2>Subscription value</h2>
      <p className="usage-meta">
        {monthly.month} · UTC calendar month · {coverage}
      </p>
      <div className="usage-table-wrap">
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">Provider</th>
              <th scope="col">Monthly plan</th>
              <th scope="col">Month to date</th>
              <th scope="col">Unpriced messages</th>
              <th scope="col">Value / fee</th>
              {!monthly.projection_deferred && (
                <>
                  <th scope="col">Month-end projection</th>
                  <th scope="col">Projected value / fee</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {monthly.providers.map((entry) => (
              <tr key={entry.provider}>
                <th scope="row">{LIMIT_PROVIDER_NAMES[entry.provider]}</th>
                <td>
                  {entry.plan === null
                    ? "No plan entered"
                    : `${entry.plan.name} · ${formatCostUsd(entry.plan_usd)}`}
                </td>
                {cells(entry)}
              </tr>
            ))}
            <tr>
              <th scope="row">Total</th>
              <td>{formatCostUsd(monthly.total.plan_usd)}</td>
              {cells(monthly.total)}
            </tr>
          </tbody>
        </table>
      </div>
      <p className="usage-section-note">
        Dollar values use public API list prices for known usage. Actual subscription charges follow
        your plan, which can include other products. Enter both plan prices for the total
        comparison.
      </p>
      <p className="usage-section-note">
        {monthly.projection_deferred
          ? "Month-end projections appear after the first 24 hours of the UTC month."
          : "The month-end projection assumes usage continues at the same rate."}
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
            saved ? "Saved." : "A matching reading was already recorded within 10 minutes.",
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
      <fieldset disabled={busy} className="limit-form">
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
    <label className="usage-filter-field">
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

function SnapshotForm({ save, provider }: { save: Save; provider: LimitProvider }) {
  return (
    <section className="limit-card">
      <h2>Add a manual reading</h2>
      <SettingsForm
        save={save}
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
        <label className="usage-filter-field">
          Window
          <select name="window">
            {LIMIT_WINDOWS.map((window) => (
              <option key={window} value={window}>
                {windowName(window)}
              </option>
            ))}
          </select>
        </label>
        <label className="usage-filter-field">
          Used %<input name="percent" type="number" min="0" max="100" step="any" required />
        </label>
        <label className="usage-filter-field">
          Observed (defaults to now)
          <input name="observed" type="datetime-local" />
        </label>
        <label className="usage-filter-field">
          Resets (optional)
          <input name="reset" type="datetime-local" />
        </label>
      </SettingsForm>
      <p className="usage-section-note">
        Enter the reset time shown by your provider for accurate charts and alerts. Times are local.
      </p>
    </section>
  );
}

function PlanForm({ save, provider }: { save: Save; provider: LimitProvider }) {
  return (
    <section className="limit-card">
      <h2>Set subscription price</h2>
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
        <ProviderField initial={provider} />
        <label className="usage-filter-field">
          Plan name
          <input name="name" maxLength={40} required />
        </label>
        <label className="usage-filter-field">
          Monthly USD
          <input name="price" type="number" min="0" max="100000" step="0.01" required />
        </label>
        <label className="usage-filter-field">
          Effective date (UTC)
          <input
            name="date"
            type="date"
            defaultValue={new Date().toISOString().slice(0, 10)}
            required
          />
        </label>
      </SettingsForm>
    </section>
  );
}

function AlertForm({ settings, save }: { settings: LimitAlertRequest; save: Save }) {
  return (
    <details className="limit-subsection">
      <summary>Phone alerts</summary>
      <SettingsForm
        save={save}
        button="Save thresholds"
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
        <label className="usage-filter-field">
          Threshold %
          <input
            name="threshold"
            type="number"
            min="1"
            max="99"
            defaultValue={settings.threshold}
            required
          />
        </label>
        <label className="usage-filter-field">
          Second threshold % (optional)
          <input
            name="second"
            type="number"
            min="1"
            max="99"
            defaultValue={settings.second_threshold ?? ""}
          />
        </label>
      </SettingsForm>
    </details>
  );
}

export function LimitsPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<LimitsResponse | null>(null);
  const [error, setError] = useState(false);
  const [provider, setProvider] = useState<LimitProvider>("codex");
  const [unit, setUnit] = useState<UsageUnit>("dollars");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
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
    const timer = window.setInterval(load, 30_000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [onUnauthorized, revision]);

  const coverage = coverageLabel(data?.devices);
  const save: Save = async (change) => {
    const result = await saveLimit(change, { onUnauthorized });
    setRevision((last) => last + 1);
    return result;
  };
  return (
    <section aria-labelledby="limits-heading">
      <h1 id="limits-heading" className="page-title">
        Subscription limits
      </h1>
      <Link to="/usage">Usage &amp; cost</Link>
      <p className="page-lead">
        Provider readings cover the subscription across devices. Holt’s usage and dollar estimates
        are {coverage}. <Link to="/usage/devices">Devices</Link>
      </p>
      {error && <p role="alert">Unable to load subscription limits.</p>}
      {data === null && !error && <p role="status">Loading subscription limits…</p>}
      {data !== null && (
        <>
          <div className="limit-toolbar">
            <label className="usage-filter-field">
              Provider windows
              <select
                value={provider}
                onChange={(event) => setProvider(event.target.value as LimitProvider)}
              >
                {LIMIT_PROVIDERS.map((name) => (
                  <option key={name} value={name}>
                    {LIMIT_PROVIDER_NAMES[name]}
                  </option>
                ))}
              </select>
            </label>
            <label className="usage-filter-field">
              Chart usage
              <select value={unit} onChange={(event) => setUnit(event.target.value as UsageUnit)}>
                <option value="dollars">API-equivalent USD</option>
                <option value="tokens">Tokens excluding cache reads</option>
              </select>
            </label>
          </div>
          <div className="limit-cards">
            {data.windows
              .filter((item) => item.provider === provider)
              .map((view) => {
                const settings = data.settings.find(
                  (item) => item.provider === provider && item.window === view.window,
                );
                return (
                  <LimitWindowCard key={view.window} view={view} unit={unit} coverage={coverage}>
                    {settings !== undefined && <AlertForm settings={settings} save={save} />}
                  </LimitWindowCard>
                );
              })}
          </div>
          <MonthlyValue monthly={data.monthly} coverage={coverage} />
          <SnapshotForm key={`${provider}-snapshot`} save={save} provider={provider} />
          <PlanForm key={`${provider}-plan`} save={save} provider={provider} />
        </>
      )}
    </section>
  );
}
