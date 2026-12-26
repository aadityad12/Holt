/** What the finished runs of one task say: the answer, a chart, and every number behind it. */
import type {
  ArenaIntervalDto,
  ArenaLimitMetricSummaryDto,
  ArenaMetricSummaryDto,
  ArenaResultsResponse,
  ArenaSetupResultDto,
  ArenaTaskVersionResultsDto,
} from "@holt/shared";
import { useId, useState } from "react";
import {
  blankReason,
  formatCount,
  formatDollars,
  formatDuration,
  formatPlan,
  formatRate,
  formatTokens,
  plural,
  setupKey,
  setupModel,
  setupNames,
  type Catalog,
} from "./format.js";
import { verdictOf, type Verdict } from "./verdict.js";

type ChartMetric = "pass_rate" | "cost_usd" | "duration_ms" | "tokens";

const METRICS: readonly {
  id: ChartMetric;
  label: string;
  title: string;
  format: (value: number) => string;
}[] = [
  {
    id: "pass_rate",
    label: "Passed",
    title: "Runs that passed the hidden tests",
    format: formatRate,
  },
  { id: "cost_usd", label: "Cost", title: "Cost of a typical run", format: formatDollars },
  { id: "duration_ms", label: "Time", title: "Time of a typical run", format: formatDuration },
  { id: "tokens", label: "Tokens", title: "Tokens of a typical run", format: formatTokens },
];

interface Reading {
  setup: ArenaSetupResultDto;
  value: number | null;
  range: ArenaIntervalDto | null;
  /** How many runs the value comes from. */
  note: string;
}

function readingOf(setup: ArenaSetupResultDto, metric: ChartMetric): Reading {
  if (metric === "pass_rate") {
    const { rate, interval, passed, n } = setup.pass_rate;
    return { setup, value: rate, range: interval, note: `${passed} of ${plural(n, "run")}` };
  }
  const { median, iqr, n } = setup[metric];
  return {
    setup,
    value: median,
    range: iqr,
    note: n === setup.runs ? plural(n, "run") : `known for ${n} of ${plural(setup.runs, "run")}`,
  };
}

const at = (value: number, max: number) => `${Math.min(100, Math.max(0, (value / max) * 100))}%`;

/** One row per setup: its value as a bar, and how sure that value is as a marker on it. */
function ResultChart({
  group,
  names,
  catalog,
}: {
  group: ArenaTaskVersionResultsDto;
  names: ReadonlyMap<string, string>;
  catalog: Catalog;
}) {
  const [picked, setPicked] = useState<ChartMetric>("pass_rate");
  const metric = METRICS.find(({ id }) => id === picked)!;
  const readings = group.setups
    .filter((setup) => setup.runs > 0)
    .map((setup) => readingOf(setup, picked))
    // The best first; what is not known last.
    .sort((a, b) => {
      if (a.value === null || b.value === null)
        return Number(a.value === null) - Number(b.value === null);
      return picked === "pass_rate" ? b.value - a.value : a.value - b.value;
    });
  const max =
    picked === "pass_rate"
      ? 1
      : Math.max(
          0,
          ...readings.map(({ value, range }) => Math.max(value ?? 0, range?.upper ?? 0)),
        ) || 1;
  const ranged = readings.some(({ range }) => range !== null);

  return (
    <section className="arena-chart" aria-label="Results chart">
      <div className="arena-segments" role="group" aria-label="Compare by">
        {METRICS.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={id === picked} onClick={() => setPicked(id)}>
            {label}
          </button>
        ))}
      </div>
      <h3 className="arena-chart-title">{metric.title}</h3>
      <ul className="arena-bars">
        {readings.map(({ setup, value, range, note }) => {
          const model = setupModel(setup, catalog);
          return (
            <li key={setupKey(setup)} className="arena-bar">
              <div className="arena-bar-name">
                <strong>{names.get(setupKey(setup))}</strong>
                {model === undefined ? null : <span className="arena-note">{model}</span>}
              </div>
              <div className="arena-bar-value">
                <strong>{value === null ? "Unknown" : metric.format(value)}</strong>
                <span className="arena-note">{note}</span>
              </div>
              <div className="arena-bar-plot">
                <svg aria-hidden="true" width="100%" height="24">
                  <rect
                    className={value === null ? "arena-track arena-track--unknown" : "arena-track"}
                    width="100%"
                    y="6"
                    height="12"
                  />
                  {value === null ? null : (
                    <>
                      <rect
                        className={range === null ? "arena-fill arena-fill--unsure" : "arena-fill"}
                        width={at(value, max)}
                        y="6"
                        height="12"
                      />
                      {/* Where the value ends, which also shows a value of 0. */}
                      <line
                        className="arena-end"
                        x1={at(value, max)}
                        x2={at(value, max)}
                        y1="6"
                        y2="18"
                      />
                    </>
                  )}
                  {range === null ? null : (
                    <g className="arena-range">
                      <line x1={at(range.lower, max)} x2={at(range.upper, max)} y1="12" y2="12" />
                      {[range.lower, range.upper].map((bound, index) => (
                        <line key={index} x1={at(bound, max)} x2={at(bound, max)} y1="8" y2="16" />
                      ))}
                    </g>
                  )}
                </svg>
                {range === null ? null : (
                  <span className="visually-hidden">
                    {picked === "pass_rate" ? "Likely between" : "Most runs between"}{" "}
                    {metric.format(range.lower)} and {metric.format(range.upper)}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="arena-scale" aria-hidden="true">
        <span>{picked === "pass_rate" ? "0%" : "0"}</span>
        {picked === "pass_rate" ? <span>50%</span> : null}
        <span>{metric.format(max)}</span>
      </div>
      <p className="arena-note">
        {picked === "pass_rate"
          ? ranged
            ? "The marker shows where the true rate most likely is (95% interval). A shorter marker is more certain."
            : "With this few runs these rates can still change a lot. A margin of error shows from 10 runs."
          : ranged
            ? "The bar is the middle run. The marker covers the middle half of the runs."
            : "The bar is the middle run."}
        {picked === "cost_usd"
          ? " Dollars are what the same tokens would cost through the API, not your bill."
          : ""}
      </p>
    </section>
  );
}

function Metric({
  label,
  summary,
  runs,
  format,
}: {
  label: string;
  summary: ArenaMetricSummaryDto | ArenaLimitMetricSummaryDto;
  runs: number;
  format: (value: number) => string;
}) {
  const reasons =
    "blank_reasons" in summary
      ? Object.entries(summary.blank_reasons).filter(([, count]) => count > 0)
      : [];
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {summary.median === null ? "Unknown" : format(summary.median)}
        {summary.iqr === null || summary.iqr.lower === summary.iqr.upper ? null : (
          <span className="arena-note">
            Middle half: {format(summary.iqr.lower)} to {format(summary.iqr.upper)}
          </span>
        )}
        {summary.median !== null && summary.n < runs ? (
          <span className="arena-note">
            Known for {summary.n} of {plural(runs, "run")}
          </span>
        ) : null}
        {reasons.map(([code, count]) => (
          <span key={code} className="arena-note">
            {plural(count, "run")}: {blankReason(code)}
          </span>
        ))}
      </dd>
    </div>
  );
}

function leftOut({ interrupted, cancelled, in_progress: active }: ArenaSetupResultDto["excluded"]) {
  return [
    ...(active > 0 ? [`${active} not finished yet`] : []),
    ...(cancelled > 0 ? [`${cancelled} cancelled`] : []),
    ...(interrupted > 0 ? [`${interrupted} interrupted`] : []),
  ].join(", ");
}

function AllNumbers({
  group,
  names,
}: {
  group: ArenaTaskVersionResultsDto;
  names: ReadonlyMap<string, string>;
}) {
  return (
    <details className="arena-more">
      <summary>All numbers</summary>
      <p className="arena-note">
        For a typical (median) run. Task version <code>{group.task_version.slice(0, 8)}</code>.
      </p>
      {group.setups.map((setup) => {
        const { runs } = setup;
        const { interval } = setup.pass_rate;
        const excluded = leftOut(setup.excluded);
        return (
          <section key={setupKey(setup)} aria-label={names.get(setupKey(setup))}>
            <h4>{names.get(setupKey(setup))}</h4>
            <dl className="arena-numbers">
              <div>
                <dt>Runs counted</dt>
                <dd>
                  {runs}
                  {excluded === "" ? null : (
                    <span className="arena-note">Left out: {excluded}</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>Passed the hidden tests</dt>
                <dd>
                  {setup.pass_rate.passed} of {setup.pass_rate.n}
                  {interval === null ? null : (
                    <span className="arena-note">
                      Likely {formatRate(interval.lower)} to {formatRate(interval.upper)}
                    </span>
                  )}
                </dd>
              </div>
              <Metric label="Cost" summary={setup.cost_usd} runs={runs} format={formatDollars} />
              <Metric
                label="Time"
                summary={setup.duration_ms}
                runs={runs}
                format={formatDuration}
              />
              <Metric label="Tokens" summary={setup.tokens} runs={runs} format={formatTokens} />
              <Metric
                label="Share of 5-hour limit"
                summary={setup.limit_5h_percent}
                runs={runs}
                format={formatPlan}
              />
              <Metric
                label="Share of weekly limit"
                summary={setup.limit_7d_percent}
                runs={runs}
                format={formatPlan}
              />
              <Metric
                label="Questions asked"
                summary={setup.questions}
                runs={runs}
                format={formatCount}
              />
              <Metric label="Early stops" summary={setup.stops} runs={runs} format={formatCount} />
            </dl>
          </section>
        );
      })}
    </details>
  );
}

const groupKey = (group: ArenaTaskVersionResultsDto) => `${group.task_id}@${group.task_version}`;

interface Entry {
  group: ArenaTaskVersionResultsDto;
  verdict: Verdict;
  /** The task has changed since these runs. */
  old: boolean;
}

/** The task with the most to say first: a named winner, then the current version, then runs. */
function entriesOf(results: ArenaResultsResponse, catalog: Catalog): Entry[] {
  const runs = (group: ArenaTaskVersionResultsDto) =>
    group.setups.reduce((sum, setup) => sum + setup.runs, 0);
  return results.groups
    .map((group) => {
      const current = catalog.tasks?.find((task) => task.id === group.task_id)?.version;
      return {
        group,
        verdict: verdictOf(group, results.min_difference_samples, catalog.recipes),
        old: current !== undefined && current !== group.task_version,
      };
    })
    .sort(
      (a, b) =>
        Number(a.old) - Number(b.old) ||
        Number(b.verdict.decided) - Number(a.verdict.decided) ||
        runs(b.group) - runs(a.group),
    );
}

export function Results({ results, catalog }: { results: ArenaResultsResponse; catalog: Catalog }) {
  const id = useId();
  const [picked, setPicked] = useState<string>();
  const entries = entriesOf(results, catalog);
  const entry = entries.find(({ group }) => groupKey(group) === picked) ?? entries[0];
  if (entry === undefined) return null;
  const { group, verdict } = entry;
  const names = setupNames(group.setups, catalog.recipes);
  const titleOf = ({ group: { task_id, task_title, task_version }, old }: Entry) =>
    `${task_title ?? task_id}${old ? ` (earlier version ${task_version.slice(0, 8)})` : ""}`;

  return (
    <section className="card arena-results" aria-labelledby={`${id}-verdict`}>
      {entries.length > 1 ? (
        <label className="arena-field">
          Results for task
          <select value={groupKey(group)} onChange={(event) => setPicked(event.target.value)}>
            {entries.map((option) => (
              <option key={groupKey(option.group)} value={groupKey(option.group)}>
                {titleOf(option)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="arena-note">{titleOf(entry)}</p>
      )}
      <h2 id={`${id}-verdict`} className="arena-verdict">
        {verdict.headline}
      </h2>
      <p>{verdict.reason}</p>
      {verdict.facts.length === 0 ? null : (
        <ul className="arena-facts">
          {verdict.facts.map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
      )}
      {group.setups.some((setup) => setup.runs > 0) ? (
        <>
          <ResultChart key={groupKey(group)} group={group} names={names} catalog={catalog} />
          <AllNumbers group={group} names={names} />
        </>
      ) : null}
    </section>
  );
}
