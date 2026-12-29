/** `/arena/:id`: one match, its setups side by side. */
import type { ArenaMatchDetailDto, ArenaRunDto } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiResponseError, fetchArenaMatch, fetchArenaResults } from "../api.js";
import { CheckIcon, CrossIcon } from "../components/icons.js";
import { relativeTime } from "../relative-time.js";
import {
  CancelMatch,
  LoadFailure,
  Loading,
  StaleNotice,
  useLoad,
  type AuthProps,
} from "./common.js";
import {
  blankReason,
  contendersOf,
  failureText,
  formatDollars,
  formatDuration,
  formatPlan,
  formatTokens,
  listOf,
  matchState,
  median,
  plural,
  runOutcome,
  setupModel,
  setupNames,
  taskTitle,
  type Catalog,
  type Contender,
} from "./format.js";
import { verdictOf, type Verdict } from "./verdict.js";

const known = (values: readonly (number | null)[]): number[] =>
  values.filter((value): value is number => value !== null);

function testsText(run: ArenaRunDto): string {
  if (run.check_passed === null) return "Not run";
  if (run.check_passed) {
    return run.status === "timed_out" ? "Passed, but the time was up" : "All passed";
  }
  return run.check_exit_code === null
    ? "Failed: the tests did not end in time"
    : `Failed (exit code ${run.check_exit_code})`;
}

function planText({ delta_percent: delta, blank_reason: reason }: ArenaRunDto["limit_5h"]): string {
  return delta === null ? `Unknown: ${blankReason(reason)}` : formatPlan(delta);
}

const INFRA_FAILURES = new Set([
  "start_failed",
  "unavailable",
  "task_permissions",
  "login_unavailable",
  "login_too_close_to_expiry",
  "sandbox_unavailable",
  "hidden_tests",
  "cleanup_failed",
  "aborted",
  "runner_error",
]);

function isInfraFailure(run: ArenaRunDto): boolean {
  return run.status === "failed" && run.failure !== null && INFRA_FAILURES.has(run.failure);
}

function RunRow({ run }: { run: ArenaRunDto }) {
  const { outcome, label } = runOutcome(run);
  const { usage } = run;
  const ended = outcome !== "active";
  const infraFailed = isInfraFailure(run);
  const facts = [
    ...(ended && usage.cost_usd !== null && usage.usage_events > 0
      ? [formatDollars(usage.cost_usd)]
      : []),
    ...(run.duration_ms !== null && ended ? [formatDuration(run.duration_ms)] : []),
  ].join(" · ");
  const summary = (
    <>
      <span className="arena-run-state" data-outcome={outcome}>
        {outcome === "passed" ? <CheckIcon /> : null}
        {outcome === "failed" || outcome === "error" ? <CrossIcon /> : null}
        {label}
      </span>
      <span className="arena-note">
        Run {run.repeat_number}
        {facts === "" ? "" : ` · ${facts}`}
      </span>
    </>
  );
  if (!ended) return <li className="arena-run arena-run--active">{summary}</li>;
  return (
    <li>
      <details className="arena-run">
        <summary>{summary}</summary>
        {run.status === "failed" ? (
          <p>
            {failureText(run.failure)}
            {run.failure === null ? null : (
              <>
                {" "}
                <code>{run.failure}</code>
              </>
            )}
          </p>
        ) : null}
        {infraFailed ? (
          <p className="arena-note">
            Excluded from overall results because this run failed due to infrastructure.
          </p>
        ) : null}
        <dl className="arena-numbers">
          <div>
            <dt>Hidden tests</dt>
            <dd>{testsText(run)}</dd>
          </div>
          <div>
            <dt>Cost</dt>
            <dd>
              {usage.usage_events === 0
                ? "No usage recorded"
                : usage.cost_usd === null
                  ? "Unknown: no price for this model"
                  : formatDollars(usage.cost_usd)}
            </dd>
          </div>
          <div>
            <dt>Tokens</dt>
            <dd>
              {usage.total_tokens === null ? "Unknown" : usage.total_tokens.toLocaleString("en-US")}
              {usage.total_tokens === null ? null : (
                <span className="arena-note">
                  {formatTokens(usage.output_tokens)} written, {formatTokens(usage.input_tokens)}{" "}
                  read, {formatTokens(usage.cache_read_tokens)} from cache
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Share of 5-hour limit</dt>
            <dd>{planText(run.limit_5h)}</dd>
          </div>
          <div>
            <dt>Share of weekly limit</dt>
            <dd>{planText(run.limit_7d)}</dd>
          </div>
          <div>
            <dt>Questions asked</dt>
            <dd>{run.questions}</dd>
          </div>
          <div>
            <dt>Early stops</dt>
            <dd>{run.stops}</dd>
          </div>
          <div>
            <dt>Session</dt>
            <dd>
              <code>{run.session_id}</code>
            </dd>
          </div>
        </dl>
      </details>
    </li>
  );
}

function ContenderCard({
  contender,
  name,
  model,
}: {
  contender: Contender;
  name: string;
  model: string | undefined;
}) {
  const { runs, passed, counted, account } = contender;
  const played = runs.filter((run) => !["queued", "running"].includes(run.status));
  const costs = known(
    played.map(({ usage }) => (usage.usage_events === 0 ? null : usage.cost_usd)),
  );
  const cost = costs.reduce((sum, value) => sum + value, 0);
  const time = median(
    known(
      runs
        .filter((run) => run.status === "finished" || run.status === "timed_out")
        .map((run) => run.duration_ms),
    ),
  );
  return (
    <section className="card arena-contender" aria-label={name}>
      <h2>{name}</h2>
      <p className="arena-note">
        {[...(model === undefined ? [] : [model]), `${account} account`].join(" · ")}
      </p>
      <p className="arena-score">
        {counted === 0 ? (
          <span className="arena-note">No finished runs</span>
        ) : runs.every((run) => run.status === "failed") ? (
          <strong>No run worked</strong>
        ) : (
          <>
            <strong>
              {passed} of {counted}
            </strong>{" "}
            passed the hidden tests
          </>
        )}
      </p>
      <dl className="arena-numbers">
        <div>
          <dt>Cost</dt>
          <dd>
            {costs.length === 0 ? "Unknown" : formatDollars(cost)}
            {costs.length > 0 && costs.length < played.length ? (
              <span className="arena-note">
                Known for {costs.length} of {plural(played.length, "run")}
              </span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Typical time</dt>
          <dd>{time === null ? "Unknown" : formatDuration(time)}</dd>
        </div>
      </dl>
      <h3 className="arena-runs-title">Runs</h3>
      <ul className="arena-runs">
        {runs.map((run) => (
          <RunRow key={run.id} run={run} />
        ))}
      </ul>
    </section>
  );
}

/** What this match alone showed. Naming a winner is left to all matches of the task together. */
function summaryOf(
  match: ArenaMatchDetailDto,
  contenders: readonly Contender[],
  names: ReadonlyMap<string, string>,
): { headline: string; reason: string } {
  const score = listOf(
    contenders
      .filter(({ counted }) => counted > 0)
      .map(({ key, passed, counted }) => `${names.get(key)} passed ${passed} of ${counted}`),
  );
  const sofar = score === "" ? "No run has finished yet." : `So far ${score}.`;
  if (match.status === "running") {
    return {
      headline: `${match.completed_runs} of ${plural(match.total_runs, "run")} done`,
      reason: sofar,
    };
  }
  if (match.status === "cancelled") {
    return {
      headline: "This match was cancelled",
      reason: score === "" ? "No run had finished." : `Before that, ${score}.`,
    };
  }
  if (match.status === "interrupted") {
    return {
      headline: "This match was interrupted",
      reason: `Holt restarted while it was running. Unfinished runs are not repeated.${score === "" ? "" : ` Before that, ${score}.`}`,
    };
  }
  const failed = match.runs.filter((run) => run.status === "failed");
  if (failed.length === match.runs.length && failed.length > 0) {
    const reasons = [...new Set(failed.map((run) => failureText(run.failure)))];
    return { headline: "No run worked", reason: reasons.join(" ") };
  }
  const top = Math.max(...contenders.map(({ passed, counted }) => passed / Math.max(counted, 1)));
  const leaders = contenders.filter(({ passed, counted }) => passed / Math.max(counted, 1) === top);
  return {
    headline:
      leaders.length === 1
        ? `${names.get(leaders[0]!.key)} passed the most runs`
        : leaders.length < contenders.length
          ? `${listOf(leaders.map(({ key }) => names.get(key)!))} passed the most runs`
          : top === 0
            ? "No setup passed"
            : "All setups passed equally often",
    reason: `${score}.`,
  };
}

/** What all matches of the same task say together, once they can be loaded. */
function useOverall(
  match: ArenaMatchDetailDto | undefined,
  recipes: Catalog["recipes"],
  onUnauthorized: () => void,
): Verdict | undefined {
  const [verdict, setVerdict] = useState<Verdict>();
  const id = match?.task_id;
  const version = match?.task_version;
  const over = match !== undefined && match.status !== "running";
  useEffect(() => {
    setVerdict(undefined);
    if (!over || id === undefined || version === undefined) return undefined;
    const controller = new AbortController();
    void fetchArenaResults({
      task: { id, version },
      signal: controller.signal,
      onUnauthorized,
    }).then(
      ({ groups, min_difference_samples: needed }) => {
        const group = groups.find(
          (entry) => entry.task_id === id && entry.task_version === version,
        );
        if (!controller.signal.aborted && group !== undefined) {
          setVerdict(verdictOf(group, needed, recipes));
        }
      },
      // The match itself is still shown.
      () => undefined,
    );
    return () => controller.abort();
  }, [over, id, version, recipes, onUnauthorized]);
  return verdict;
}

const isRunning = (match: ArenaMatchDetailDto) => match.status === "running";

export function MatchPage({ catalog, onUnauthorized }: AuthProps & { catalog: Catalog }) {
  const { id = "" } = useParams<{ id: string }>();
  const load = useCallback(
    (signal: AbortSignal) =>
      fetchArenaMatch(id, { signal, onUnauthorized }).then((answer) => answer.match),
    [id, onUnauthorized],
  );
  const { data: match, failure, reload, setData } = useLoad(load, isRunning);
  const overall = useOverall(match, catalog.recipes, onUnauthorized);

  if (match === undefined) {
    const missing = failure instanceof ApiResponseError && failure.status === 404;
    return (
      <section aria-labelledby="arena-match">
        <p>
          <Link to="/arena" className="arena-back">
            All matches
          </Link>
        </p>
        <h1 id="arena-match" className="page-title">
          {missing ? "Match not found" : "Match"}
        </h1>
        {missing ? (
          <p className="page-lead">There is no match at this address.</p>
        ) : failure === undefined ? (
          <Loading>Loading match…</Loading>
        ) : (
          <LoadFailure failure={failure} fallback="Unable to load the match." onRetry={reload} />
        )}
      </section>
    );
  }

  const running = isRunning(match);
  const contenders = contendersOf(match.runs);
  const names = setupNames(
    contenders.map(({ setup }) => setup),
    catalog.recipes,
  );
  const { headline, reason } = summaryOf(match, contenders, names);
  const again = new URLSearchParams([
    ["task", match.task_id],
    ...contenders.map(({ setup }) => ["setup", setup.recipe_id]),
    ["repeats", String(match.repeats)],
  ]);
  const failedSetups = contenders.filter(({ runs }) =>
    runs.some((run) => run.status === "failed" || run.status === "interrupted"),
  );
  const retryFailed =
    failedSetups.length >= 2 && failedSetups.length < contenders.length
      ? new URLSearchParams([
          ["task", match.task_id],
          ...failedSetups.map(({ setup }) => ["setup", setup.recipe_id]),
          ["repeats", String(match.repeats)],
        ])
      : null;
  return (
    <section aria-labelledby="arena-match">
      <p>
        <Link to="/arena" className="arena-back">
          All matches
        </Link>
      </p>
      <h1 id="arena-match" className="page-title">
        {taskTitle(match.task_id, catalog.tasks)}
      </h1>
      <p className="item-row-meta arena-match-meta">
        <span className="session-state" data-status={match.status}>
          {running ? "Running" : matchState(match)}
        </span>{" "}
        {running
          ? `Started ${relativeTime(match.started_at)}`
          : `Ended ${relativeTime(match.ended_at ?? match.started_at)}`}
        {match.ended_at === null
          ? null
          : `, took ${formatDuration(Math.max(0, Date.parse(match.ended_at) - Date.parse(match.started_at)))}`}
      </p>
      {running ? <StaleNotice failure={failure} /> : null}

      <div className="card arena-summary">
        <div role="status">
          <h2 className="arena-verdict">{headline}</h2>
          <p>{reason}</p>
        </div>
        {running ? (
          <>
            <progress
              value={match.completed_runs}
              max={match.total_runs}
              aria-label="Runs finished"
            />
            <p className="arena-note">
              {match.running_runs} running, {match.queued_runs} waiting. You can leave this page;
              the match goes on.
            </p>
            <CancelMatch
              matchId={match.id}
              onUnauthorized={onUnauthorized}
              onCancelled={setData}
              onEnded={reload}
            />
          </>
        ) : (
          <>
            {overall === undefined ? null : (
              <p>
                <strong>All matches on this task:</strong> {overall.short}
              </p>
            )}
            <div className="arena-actions">
              <Link to={`/arena/new?${again.toString()}`} className="btn-link">
                Run it again
              </Link>
              {retryFailed === null ? null : (
                <Link to={`/arena/new?${retryFailed.toString()}`} className="btn-secondary">
                  Retry failed setups
                </Link>
              )}
            </div>
          </>
        )}
      </div>

      <div className="arena-contenders">
        {contenders.map((contender) => (
          <ContenderCard
            key={contender.key}
            contender={contender}
            name={names.get(contender.key)!}
            model={setupModel(contender.setup, catalog)}
          />
        ))}
      </div>
      <p className="arena-note">
        Dollars are what the same tokens would cost through the API, not your bill. Holt keeps each
        run’s test result and usage, not the code it wrote.
      </p>
    </section>
  );
}
