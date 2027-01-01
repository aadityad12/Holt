import type {
  ChatProviderModelsDto,
  EvaluationGroup,
  EvaluationsResponse,
  ExperimentsResponse,
} from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchChatModels, UnauthorizedError } from "../api.js";
import { fetchEvaluations, fetchExperiments, rebuildEvaluations } from "../api/evaluations.js";
import { ExperimentsSection } from "./ExperimentsSection.js";
import { LoadError } from "./LoadError.js";
import { UsageNav } from "./UsageNav.js";
import { formatCostUsd, formatTokensShort, providerName } from "./usage-format.js";
import "../styles/usage.css";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en-US", { style: "percent" });

/**
 * A figure and, in small text, how far it can be trusted. `n` is the sample
 * behind this figure. It is only named when it is too small and the row's own
 * sample is not, because the row already says so for all of its figures.
 */
function Figure({
  n,
  of,
  group,
  minimum,
  range,
  children,
}: {
  n: number;
  of: string;
  group: EvaluationGroup;
  minimum: number;
  range?: string | null;
  children: ReactNode;
}) {
  const few = n < minimum && group.sessions >= minimum;
  return (
    <span>
      {children}
      {range != null && <span className="usage-note">{range}</span>}
      {few && n > 0 && (
        <span className="usage-note">
          too few ({n} {of})
        </span>
      )}
    </span>
  );
}

function Rate({
  rate,
  group,
  minimum,
}: {
  rate: EvaluationGroup["tests_passed"];
  group: EvaluationGroup;
  minimum: number;
}) {
  return (
    <Figure
      n={rate.n}
      of="known"
      group={group}
      minimum={minimum}
      range={
        rate.interval === null
          ? null
          : `likely ${percent.format(rate.interval.lower)} to ${percent.format(rate.interval.upper)}`
      }
    >
      {rate.n === 0 ? "unknown" : `${rate.count} of ${rate.n}`}
    </Figure>
  );
}

function Median({
  median,
  of = "sessions",
  group,
  minimum,
  format,
}: {
  median: EvaluationGroup["cost"];
  of?: string;
  group: EvaluationGroup;
  minimum: number;
  format: (value: number) => string;
}) {
  return (
    <Figure
      n={median.n}
      of={of}
      group={group}
      minimum={minimum}
      range={
        median.iqr === null
          ? null
          : `mostly ${format(median.iqr.lower)} to ${format(median.iqr.upper)}`
      }
    >
      {median.value === null ? "unknown" : format(median.value)}
    </Figure>
  );
}

const minutes = (seconds: number) =>
  seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${number.format(seconds / 3600)} h`;

function EvaluationRow({
  group,
  split,
  detail,
  minimum,
}: {
  group: EvaluationGroup;
  split: boolean;
  detail: boolean;
  minimum: number;
}) {
  const { cost_per_merge: costPerMerge } = group;
  const shared = { group, minimum };
  const more: [string, ReactNode][] = [
    ["PRs opened", <Rate rate={group.pr_opened} {...shared} />],
    ["PRs closed without merging", <Rate rate={group.pr_closed} {...shared} />],
    ["Changes requested", <Rate rate={group.changes_requested} {...shared} />],
    [
      "Review rounds",
      <Median median={group.review_rounds} of="PRs" format={number.format} {...shared} />,
    ],
    [
      "Cost per session",
      <>
        <Median median={group.cost} format={formatCostUsd} {...shared} />
        {group.unknown_cost > 0 && (
          <span className="usage-note">price unknown for {group.unknown_cost}</span>
        )}
      </>,
    ],
    ["Tokens per session", <Median median={group.tokens} format={formatTokensShort} {...shared} />],
    [
      "Days to merge",
      <Median median={group.days_to_merge} of="PRs" format={number.format} {...shared} />,
    ],
  ];
  return (
    <>
      <tr>
        <th scope="row">
          <span className="usage-name">{group.model ?? "Unknown model"}</span>
          <span className="usage-note">
            {group.provider === null ? "Unknown provider" : providerName(group.provider)}
            {split && ` · ${group.mode ?? "unknown mode"} · ${group.task_kind ?? "unknown task"}`}
          </span>
        </th>
        <td data-label="Sessions">
          <span>
            {group.sessions}
            {group.sessions < minimum && <span className="usage-few">too few</span>}
          </span>
        </td>
        <td data-label="Tests passed">
          <Rate rate={group.tests_passed} {...shared} />
        </td>
        <td data-label="PRs merged">
          <Rate rate={group.pr_merged} {...shared} />
        </td>
        <td data-label="Cost per merged PR">
          <Figure
            n={costPerMerge.n}
            of={costPerMerge.n === 1 ? "PR" : "PRs"}
            {...shared}
            range={
              costPerMerge.excluded > 0
                ? `price unknown for ${costPerMerge.excluded} more ${costPerMerge.excluded === 1 ? "PR" : "PRs"}`
                : null
            }
          >
            {costPerMerge.value !== null
              ? formatCostUsd(costPerMerge.value)
              : costPerMerge.excluded > 0
                ? "unknown"
                : "none yet"}
          </Figure>
        </td>
        <td data-label="Time">
          <Median median={group.duration_seconds} format={minutes} {...shared} />
        </td>
      </tr>
      {detail && (
        <tr className="usage-detail-row">
          <td colSpan={6}>
            <dl className="usage-detail">
              {more.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}

export function EvaluationsPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<EvaluationsResponse | null>(null);
  const [experiments, setExperiments] = useState<ExperimentsResponse | null>(null);
  const [experimentsReady, setExperimentsReady] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);
  const [providers, setProviders] = useState<readonly ChatProviderModelsDto[]>([]);
  const [split, setSplit] = useState(false);
  const [detail, setDetail] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const experimentsRequest = useRef<AbortController | undefined>(undefined);

  const loadExperiments = useCallback(() => {
    experimentsRequest.current?.abort();
    const controller = new AbortController();
    experimentsRequest.current = controller;
    void fetchExperiments({ signal: controller.signal, onUnauthorized }).then(
      (body) => {
        if (!controller.signal.aborted) {
          setExperiments(body);
          setExperimentsReady(true);
        }
      },
      () => {
        if (!controller.signal.aborted) setExperimentsReady(true);
      },
    );
  }, [onUnauthorized]);

  const load = useCallback(
    (rebuild: boolean) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setBusy(true);
      setError("");
      setUpdated(false);
      const fetch = rebuild ? rebuildEvaluations : fetchEvaluations;
      void fetch({ signal: controller.signal, onUnauthorized }).then(
        (body) => {
          if (controller.signal.aborted) return;
          setData(body);
          setBusy(false);
          setUpdated(rebuild);
          if (rebuild) loadExperiments();
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          setBusy(false);
          if (!(err instanceof UnauthorizedError)) {
            setError(rebuild ? "Unable to update the results." : "Unable to load the evaluations.");
          }
        },
      );
    },
    [loadExperiments, onUnauthorized],
  );

  useEffect(() => {
    const modelsController = new AbortController();
    load(false);
    loadExperiments();
    void fetchChatModels({ signal: modelsController.signal, onUnauthorized }).then(
      (body) => {
        if (!modelsController.signal.aborted) {
          setProviders(body.providers);
          setModelsReady(true);
        }
      },
      () => {
        if (!modelsController.signal.aborted) setModelsReady(true);
      },
    );
    return () => {
      request.current?.abort();
      experimentsRequest.current?.abort();
      modelsController.abort();
    };
  }, [load, loadExperiments, onUnauthorized]);

  const rows = split ? data?.by_mode_and_task_kind : data?.by_model;
  return (
    <section className="usage-page" aria-labelledby="evaluations-heading">
      <h1 className="page-title" id="evaluations-heading">
        Evaluations
      </h1>
      <UsageNav />
      <p className="page-lead">Which model gives merged work, and at what cost?</p>
      <div className="usage-segments" role="group" aria-label="Group by">
        <button type="button" aria-pressed={!split} onClick={() => setSplit(false)}>
          Model
        </button>
        <button type="button" aria-pressed={split} onClick={() => setSplit(true)}>
          Model and task
        </button>
      </div>
      {error && <LoadError message={error} onRetry={() => load(data !== null)} />}
      {data === null || !experimentsReady || !modelsReady ? (
        error === "" && (
          <div className="card usage-loading">
            <p role="status">Loading evaluations…</p>
          </div>
        )
      ) : (
        <>
          {busy && <p role="status">Updating results…</p>}
          {updated && <p role="status">Results updated.</p>}
          {rows !== undefined && (
            <div className="card">
              {rows.length === 0 ? (
                <p className="usage-empty">No finished sessions to compare yet.</p>
              ) : (
                <>
                  <table className="usage-table usage-stack">
                    <thead>
                      <tr>
                        <th scope="col">{split ? "Model and task" : "Model"}</th>
                        {[
                          "Sessions",
                          "Tests passed",
                          "PRs merged",
                          "Cost per merged PR",
                          "Time",
                        ].map((label) => (
                          <th key={label} scope="col">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <EvaluationRow
                          key={JSON.stringify([row.provider, row.model, row.mode, row.task_kind])}
                          group={row}
                          split={split}
                          detail={detail}
                          minimum={data.min_comparison_samples}
                        />
                      ))}
                    </tbody>
                  </table>
                  <div className="usage-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setDetail(!detail)}
                    >
                      {detail ? "Hide other figures" : "Show other figures"}
                    </button>
                  </div>
                </>
              )}
              <p className="usage-note">
                “Too few” means fewer than {data.min_comparison_samples}, not enough to compare.
                Results also depend on the project and on your own edits.
              </p>
            </div>
          )}
          {experiments !== null && (
            <ExperimentsSection
              experiments={experiments.experiments}
              taskKinds={experiments.task_kinds}
              providers={providers}
              onChanged={loadExperiments}
              onUnauthorized={onUnauthorized}
            />
          )}
          <div className="usage-disclosures">
            <details className="usage-disclosure">
              <summary>How to read this</summary>
              <div>
                <ul>
                  <li>Compare rows with the same kind of task.</li>
                  <li>“Likely” is a 95% interval. “Mostly” is the middle half of the sessions.</li>
                  <li>Costs are estimates at API prices. Times and costs are medians.</li>
                  <li>Cost per merged PR only counts PRs where every session has a known price.</li>
                  <li>Each PR counts once in a row. A very quick review round can be missed.</li>
                </ul>
              </div>
            </details>
          </div>
          <footer className="usage-footer">
            <button type="button" className="btn-quiet" disabled={busy} onClick={() => load(true)}>
              Update results
            </button>
            <a href="/api/evaluations.csv" download>
              Download CSV
            </a>
          </footer>
        </>
      )}
    </section>
  );
}
