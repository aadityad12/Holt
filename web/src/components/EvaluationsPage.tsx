import type {
  ChatProviderModelsDto,
  EvaluationGroup,
  EvaluationsResponse,
  ExperimentsResponse,
} from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  fetchChatModels,
  fetchEvaluations,
  fetchExperiments,
  rebuildEvaluations,
  UnauthorizedError,
} from "../api.js";
import { ExperimentsSection } from "./ExperimentsSection.js";
import { UsageNav } from "./UsageNav.js";
import { formatCostUsd, formatTokens } from "./UsagePage.js";

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat(undefined, { style: "percent" });

function SampleCell({ n, minimum, children }: { n: number; minimum: number; children: ReactNode }) {
  return (
    <td>
      <div>{children}</div>
      <div className="evaluation-sample">
        n = {n}
        {n < minimum && " · too few"}
      </div>
    </td>
  );
}

function RateCell({ rate, minimum }: { rate: EvaluationGroup["tests_passed"]; minimum: number }) {
  return (
    <SampleCell n={rate.n} minimum={minimum}>
      {rate.n === 0 ? "Unknown" : `${rate.count} of ${rate.n}`}
      {rate.interval !== null && (
        <div>
          95% interval {percent.format(rate.interval.lower)} to{" "}
          {percent.format(rate.interval.upper)}
        </div>
      )}
    </SampleCell>
  );
}

function MedianCell({
  median,
  minimum,
  format,
  children,
}: {
  median: EvaluationGroup["cost"];
  minimum: number;
  format: (value: number) => string;
  children?: ReactNode;
}) {
  return (
    <SampleCell n={median.n} minimum={minimum}>
      {median.value === null ? "n/a" : format(median.value)}
      {median.iqr !== null && (
        <div>
          IQR {format(median.iqr.lower)} to {format(median.iqr.upper)}
        </div>
      )}
      {children}
    </SampleCell>
  );
}

function EvaluationRow({
  group,
  split,
  minimum,
}: {
  group: EvaluationGroup;
  split: boolean;
  minimum: number;
}) {
  const { cost_per_merge: costPerMerge } = group;
  return (
    <tr>
      <th scope="row">
        {group.provider ?? "Unknown provider"} / {group.model ?? "Unknown model"}
        {split && (
          <div>
            {group.mode ?? "Unknown mode"} / {group.task_kind ?? "Unknown task kind"}
          </div>
        )}
      </th>
      <SampleCell n={group.sessions} minimum={minimum}>
        {group.sessions}
      </SampleCell>
      <RateCell rate={group.tests_passed} minimum={minimum} />
      <RateCell rate={group.pr_opened} minimum={minimum} />
      <RateCell rate={group.pr_merged} minimum={minimum} />
      <RateCell rate={group.pr_closed} minimum={minimum} />
      <RateCell rate={group.changes_requested} minimum={minimum} />
      <MedianCell median={group.review_rounds} minimum={minimum} format={number.format} />
      <MedianCell median={group.cost} minimum={minimum} format={formatCostUsd}>
        <div className="evaluation-sample">Price unknown for {group.unknown_cost}</div>
      </MedianCell>
      <MedianCell median={group.tokens} minimum={minimum} format={formatTokens} />
      <MedianCell
        median={group.duration_seconds}
        minimum={minimum}
        format={(value) => `${number.format(value / 60)} min`}
      />
      <MedianCell
        median={group.days_to_merge}
        minimum={minimum}
        format={(value) => `${number.format(value)} days`}
      />
      <SampleCell n={costPerMerge.n} minimum={minimum}>
        {costPerMerge.value === null ? "n/a" : formatCostUsd(costPerMerge.value)}
        {costPerMerge.excluded > 0 && (
          <div className="evaluation-sample">Price unknown for {costPerMerge.excluded} PRs</div>
        )}
      </SampleCell>
    </tr>
  );
}

export function EvaluationsPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<EvaluationsResponse | null>(null);
  const [experiments, setExperiments] = useState<ExperimentsResponse | null>(null);
  const [providers, setProviders] = useState<readonly ChatProviderModelsDto[]>([]);
  const [split, setSplit] = useState(false);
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
        if (!controller.signal.aborted) setExperiments(body);
      },
      () => undefined,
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
          if (rebuild && experiments !== null) loadExperiments();
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          setBusy(false);
          if (!(err instanceof UnauthorizedError)) {
            setError(rebuild ? "Unable to rebuild outcomes." : "Unable to load evaluations.");
          }
        },
      );
    },
    [experiments, loadExperiments, onUnauthorized],
  );

  useEffect(() => {
    const modelsController = new AbortController();
    load(false);
    loadExperiments();
    void fetchChatModels({ signal: modelsController.signal, onUnauthorized }).then(
      (body) => {
        if (!modelsController.signal.aborted) setProviders(body.providers);
      },
      () => undefined,
    );
    return () => {
      request.current?.abort();
      experimentsRequest.current?.abort();
      modelsController.abort();
    };
  }, [load, loadExperiments, onUnauthorized]);

  const rows = split ? data?.by_mode_and_task_kind : data?.by_model;
  return (
    <section className="evaluations-page" aria-labelledby="evaluations-heading">
      <h1 className="page-title" id="evaluations-heading">
        Evaluations
      </h1>
      <UsageNav />
      <p className="page-lead">
        Compare finished sessions using test results, pull requests and API-equivalent cost.
      </p>
      <div className="card">
        <div className="usage-toolbar">
          <div className="theme-switch" role="group" aria-label="Group evaluations">
            <button
              type="button"
              className="theme-btn"
              aria-pressed={!split}
              onClick={() => setSplit(false)}
            >
              Provider and model
            </button>
            <button
              type="button"
              className="theme-btn"
              aria-pressed={split}
              onClick={() => setSplit(true)}
            >
              Project mode and task kind
            </button>
          </div>
          <div className="evaluation-actions">
            <a className="btn-secondary" href="/api/evaluations.csv" download>
              Download CSV
            </a>
            <button
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => load(true)}
            >
              Rebuild outcomes
            </button>
          </div>
        </div>
        {busy && (
          <p role="status">{data === null ? "Loading evaluations…" : "Rebuilding outcomes…"}</p>
        )}
        {updated && <p role="status">Outcomes rebuilt.</p>}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        {rows?.length === 0 && (
          <p className="page-lead">No finished sessions have been evaluated.</p>
        )}
        {data !== null && rows !== undefined && rows.length > 0 && (
          <div
            className="usage-table-wrap"
            role="region"
            aria-label="Evaluation comparison table"
            tabIndex={0}
          >
            <table className="usage-table">
              <thead>
                <tr>
                  <th scope="col">{split ? "Setup / project mode and task kind" : "Setup"}</th>
                  {[
                    "Sessions",
                    "Tests passed",
                    "PRs opened",
                    "PRs merged",
                    "PRs closed",
                    "Changes requested",
                    "Median review rounds",
                    "Median cost",
                    "Median tokens",
                    "Median duration",
                    "Median days to merge",
                    "Cost per merged PR",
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
                    minimum={data.min_comparison_samples}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="evaluation-limits">
          <p>
            Merges depend heavily on the project and the owner’s edits and replies. Compare within a
            project mode and task kind.
          </p>
          <p>
            Review rounds that start and end between Scout snapshots can be missed. Each PR counts
            once per group.
          </p>
          <p>
            Cost per merged PR uses PRs with a known price for every session in the group. IQR is
            the middle 50% of the sample.
          </p>
        </div>
      </div>
      {experiments !== null && (
        <ExperimentsSection
          experiments={experiments.experiments}
          taskKinds={experiments.task_kinds}
          providers={providers}
          onChanged={loadExperiments}
          onUnauthorized={onUnauthorized}
        />
      )}
    </section>
  );
}
