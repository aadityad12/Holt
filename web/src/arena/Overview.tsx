/** `/arena`: which setup wins, then the matches, the running one first. */
import type {
  ArenaMatchDetailDto,
  ArenaMatchesResponse,
  ArenaMatchSummaryDto,
  ArenaWaitingMatchDto,
} from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  fetchArenaMatch,
  fetchArenaMatches,
  fetchArenaResults,
  removeWaitingArenaMatch,
  UnauthorizedError,
} from "../api.js";
import { relativeTime } from "../relative-time.js";
import {
  LoadFailure,
  Loading,
  refusalText,
  StaleNotice,
  useLoad,
  type AuthProps,
} from "./common.js";
import {
  contendersOf,
  matchState,
  plural,
  setupKey,
  setupNames,
  taskTitle,
  type Catalog,
} from "./format.js";
import { Results } from "./Results.js";

const FIRST_MATCHES = 10;

function MatchRow({
  match,
  catalog,
  onUnauthorized,
}: AuthProps & { match: ArenaMatchSummaryDto; catalog: Catalog }) {
  const hasInlineContenders = match.contenders !== undefined;
  const [detail, setDetail] = useState<ArenaMatchDetailDto>();
  const { id, status, completed_runs: completed } = match;
  useEffect(() => {
    if (hasInlineContenders) return undefined;
    const controller = new AbortController();
    void fetchArenaMatch(id, { signal: controller.signal, onUnauthorized }).then(
      (answer) => {
        if (!controller.signal.aborted) setDetail(answer.match);
      },
      // The row still says what the list knew.
      () => undefined,
    );
    return () => controller.abort();
  }, [hasInlineContenders, id, status, completed, onUnauthorized]);

  const inlineContenders = match.contenders?.map((entry) => ({
    key: setupKey(entry),
    setup: { recipe_id: entry.recipe_id, recipe_version: entry.recipe_version },
    passed: entry.passed_runs,
    counted: entry.counted_runs,
    allFailed: entry.counted_runs > 0 && entry.failed_runs === entry.counted_runs,
  }));
  const fallbackContenders =
    inlineContenders ??
    contendersOf(detail?.runs ?? []).map(({ key, setup, passed, counted, runs }) => ({
      key,
      setup,
      passed,
      counted,
      allFailed: counted > 0 && runs.every((run) => run.status === "failed"),
    }));
  const names = setupNames(
    fallbackContenders.map(({ setup }) => setup),
    catalog.recipes,
  );
  return (
    <article className="card session-row">
      <div className="session-row-main">
        <h3 className="feed-card-title">
          <Link to={`/arena/${id}`} className="session-row-link">
            {taskTitle(match.task_id, catalog.tasks)}
          </Link>
        </h3>
        <p className="item-row-meta">
          {fallbackContenders.map(({ key, passed, counted, allFailed }) => (
            <span key={key} className="meta-part">
              {names.get(key)}
              {counted === 0
                ? ""
                : allFailed
                  ? ": no run worked"
                  : `: ${passed} of ${counted} passed`}
            </span>
          ))}
          <span className="meta-part">{relativeTime(match.ended_at ?? match.started_at)}</span>
        </p>
      </div>
      <span className="session-state" data-status={status}>
        {matchState(match)}
      </span>
    </article>
  );
}

const anyRunning = ({ matches }: { matches: readonly ArenaMatchSummaryDto[] }) =>
  matches.some((match) => match.status === "running");

const WHY_WAITING: Record<NonNullable<ArenaWaitingMatchDto["reason"]>, string> = {
  no_reading: "Holt has no recent reading of a limit it uses",
  no_room: "Too much of the limit is used already",
  no_estimate: "No earlier run shows how much of the limit it uses, so it cannot start by itself",
  too_big: "It may not fit in what is left",
  too_long: "It may not end before the reset",
  changed: "The task or a setup has changed since. Remove it and set it up again",
};

/** The matches that start when quota is left over. */
function WaitingMatches({
  waiting,
  isOn,
  catalog,
  onUnauthorized,
  onChange,
}: AuthProps & {
  waiting: readonly ArenaWaitingMatchDto[];
  isOn: boolean;
  catalog: Catalog;
  onChange: (answer: ArenaMatchesResponse) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remove = (id: string) => {
    setBusy(true);
    setError("");
    void removeWaitingArenaMatch(id, { onUnauthorized })
      .then(onChange, (failure: unknown) => {
        if (!(failure instanceof UnauthorizedError))
          setError(refusalText(failure, "Unable to remove the match."));
      })
      .finally(() => setBusy(false));
  };
  return (
    <section className="feed-section arena-waiting" aria-labelledby="arena-waiting">
      <div className="feed-section-head">
        <h2 id="arena-waiting" className="feed-section-title">
          Waiting for left over quota
        </h2>
        <span className="feed-section-count">{waiting.length}</span>
      </div>
      {isOn ? null : (
        <p className="arena-note">
          These do not start while using quota before it resets is off.{" "}
          <Link to="/usage/limits">Turn it on in Limits</Link>
        </p>
      )}
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="row-list">
        {waiting.map((match) => {
          const title = taskTitle(match.task_id, catalog.tasks);
          return (
            <article key={match.id} className="card session-row">
              <div className="session-row-main">
                <h3 className="feed-card-title">{title}</h3>
                <p className="item-row-meta">
                  <span className="meta-part">
                    {match.setup_count} setups, {plural(match.repeats, "run")} each
                  </span>
                  <span className="meta-part">Added {relativeTime(match.created_at)}</span>
                  {match.reason === null ? null : (
                    <span className="meta-part">{WHY_WAITING[match.reason]}</span>
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                aria-label={`Remove “${title}”`}
                onClick={() => remove(match.id)}
              >
                Remove
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}

export function Overview({ catalog, onUnauthorized }: AuthProps & { catalog: Catalog }) {
  const [all, setAll] = useState(false);
  const loadMatches = useCallback(
    (signal: AbortSignal) => fetchArenaMatches({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const list = useLoad(loadMatches, anyRunning);
  const matches = list.data?.matches;
  // Results change only when another run ends.
  const ended = matches?.reduce((sum, match) => sum + match.completed_runs, 0);
  const [results, setResults] = useState<Awaited<ReturnType<typeof fetchArenaResults>>>();
  const [resultsFailure, setResultsFailure] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (ended === undefined) return undefined;
    const controller = new AbortController();
    void fetchArenaResults({ signal: controller.signal, onUnauthorized }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setResults(answer);
        setResultsFailure(undefined);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setResultsFailure(failure);
      },
    );
    return () => controller.abort();
  }, [ended, attempt, onUnauthorized]);

  const running = matches?.find((match) => match.status === "running");
  const ordered = [...(matches ?? [])].sort(
    (a, b) => Number(b.status === "running") - Number(a.status === "running"),
  );
  const shown = all ? ordered : ordered.slice(0, FIRST_MATCHES);

  return (
    <section aria-labelledby="arena-heading">
      <div className="arena-head">
        <h1 id="arena-heading" className="page-title">
          Arena
        </h1>
        <div className="arena-actions">
          {catalog.recipes !== null ? (
            <Link to="/arena/setups" className="btn-secondary">
              Setups
            </Link>
          ) : null}
          {matches === undefined || matches.length === 0 ? null : running !== undefined ? (
            <Link to={`/arena/${running.id}`} className="btn-link">
              Watch running match
            </Link>
          ) : (
            <Link to="/arena/new" className="btn-link">
              New match
            </Link>
          )}
        </div>
      </div>

      {(list.data?.waiting ?? []).length === 0 ? null : (
        <WaitingMatches
          waiting={list.data!.waiting!}
          isOn={list.data!.leftover === true}
          catalog={catalog}
          onUnauthorized={onUnauthorized}
          onChange={list.setData}
        />
      )}
      {matches === undefined ? (
        list.failure === undefined ? (
          <Loading>Loading matches…</Loading>
        ) : (
          <LoadFailure
            failure={list.failure}
            fallback="Unable to load Arena."
            onRetry={list.reload}
          />
        )
      ) : matches.length === 0 ? (
        <div className="card arena-empty">
          <h2>No matches yet</h2>
          <p>
            Find out which model does your kind of work best. A match gives the same coding task to
            two or more models, then checks each result with tests they never saw.
          </p>
          <Link to="/arena/new" className="btn-link">
            Set up a match
          </Link>
        </div>
      ) : (
        <>
          <StaleNotice failure={list.failure} />
          {results !== undefined ? (
            <Results results={results} catalog={catalog} />
          ) : resultsFailure === undefined ? (
            <Loading>Loading results…</Loading>
          ) : (
            <div className="card arena-failure" role="alert">
              <p>{refusalText(resultsFailure, "Unable to load the results.")}</p>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setResultsFailure(undefined);
                  setAttempt((count) => count + 1);
                }}
              >
                Try again
              </button>
            </div>
          )}
          <section className="feed-section" aria-labelledby="arena-matches">
            <div className="feed-section-head">
              <h2 id="arena-matches" className="feed-section-title">
                Matches
              </h2>
              <span className="feed-section-count">{matches.length}</span>
            </div>
            <div className="row-list">
              {shown.map((match) => (
                <MatchRow
                  key={match.id}
                  match={match}
                  catalog={catalog}
                  onUnauthorized={onUnauthorized}
                />
              ))}
            </div>
            {shown.length < ordered.length ? (
              <button type="button" className="btn-secondary" onClick={() => setAll(true)}>
                Show all {plural(ordered.length, "match", "matches")}
              </button>
            ) : null}
          </section>
        </>
      )}
    </section>
  );
}
