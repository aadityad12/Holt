/** `/arena/:id`: one match, a column for each setup and a cell for each run. */
import {
  arenaRunVerdict,
  type ArenaMatchDetailDto,
  type ArenaResultsResponse,
  type ArenaRunDto,
  type ArenaTaskSummaryDto,
} from "@holt/shared";
import type { ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { cancelArenaMatch, deleteArenaMatch } from "../api.js";
import { CheckIcon, CrossIcon } from "../components/icons.js";
import { relativeTime } from "../relative-time.js";
import {
  answerOfGroup,
  bestLine,
  byResult,
  contendersOf,
  groupKey,
  rowsOfGroup,
  type Contender,
} from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  ConfirmAction,
  DOLLARS_NOTE,
  isActive,
  isRunning,
  isStopping,
  StaleNotice,
  Unloaded,
  useMatch,
  useResults,
} from "./common.js";
import {
  failureText,
  formatDollars,
  formatDuration,
  formatRate,
  orUnknown,
  plural,
  runCost,
  runLabel,
  taskTitle,
  type Catalog,
} from "./format.js";

/** The result of a run as a mark and words, so that its colour is never the only sign. */
export function RunState({ run }: { run: ArenaRunDto }) {
  const verdict = arenaRunVerdict(run);
  return (
    <span className="arena-state" data-verdict={verdict}>
      {verdict === "passed" ? <CheckIcon /> : verdict === "failed" ? <CrossIcon /> : null}
      {runLabel(run)}
    </span>
  );
}

function RunCell({ run, limitMs: allowed }: { run: ArenaRunDto; limitMs: number | undefined }) {
  // The limit is on the setup's own work, not on testing what it left.
  const limitMs = run.phase === "checking" ? undefined : allowed;
  const name = `Run ${run.repeat_number}`;
  if (run.status === "queued") {
    return (
      <div className="arena-cell">
        <span className="arena-note">{name}</span>
        <span className="arena-quiet">{runLabel(run)}</span>
      </div>
    );
  }
  const elapsed =
    run.status === "running" && run.started_at !== null
      ? Math.max(0, Date.now() - Date.parse(run.started_at))
      : null;
  return (
    <ArenaLink to={`/arena/${run.match_id}/runs/${run.id}`} className="arena-cell">
      <span className="arena-note">{name}</span>
      <RunState run={run} />
      {elapsed !== null ? (
        <>
          {limitMs === undefined ? null : (
            <progress value={Math.min(elapsed, limitMs)} max={limitMs} aria-label="Time used" />
          )}
          <span className="arena-note">
            {formatDuration(elapsed)}
            {limitMs === undefined ? "" : ` of ${formatDuration(limitMs)}`}
          </span>
        </>
      ) : arenaRunVerdict(run) === "broken" ? (
        <span className="arena-note">Does not count</span>
      ) : (
        <span className="arena-note">
          {[
            ...(runCost(run) === null ? [] : [formatDollars(runCost(run)!)]),
            ...(run.duration_ms === null ? [] : [formatDuration(run.duration_ms)]),
          ].join(" · ")}
        </span>
      )}
    </ArenaLink>
  );
}

const newMatch = (task: string, setups: readonly Contender[], repeats: number): string =>
  `/arena/new?${new URLSearchParams([
    ["task", task],
    ...setups.map(({ key }) => ["setup", key]),
    ["repeats", String(repeats)],
  ]).toString()}`;

/** Broken runs say nothing about a setup, so they are named apart, with what to do about them. */
function BrokenRuns({
  taskId,
  contenders,
}: {
  /** Undefined for a deleted task, which cannot run again. */
  taskId: string | undefined;
  contenders: Contender[];
}) {
  const broken = contenders.filter((entry) => entry.broken.length > 0);
  if (broken.length === 0) return null;
  const most = Math.max(...broken.map((entry) => entry.broken.length));
  return (
    <div className="arena-notice">
      {broken.map((entry) => (
        <div key={entry.key} className="arena-notice-row">
          <p>
            <strong>
              {entry.name}: {plural(entry.broken.length, "run")} broke.
            </strong>{" "}
            {[...new Set(entry.broken.map((run) => failureText(run.failure)))].join(" ")}
          </p>
          {taskId === undefined ? null : (
            <ArenaLink
              to={newMatch(taskId, [entry], entry.broken.length)}
              className="btn-secondary"
              aria-label={`Repeat ${plural(entry.broken.length, "broken run")} of ${entry.name}`}
            >
              Repeat {plural(entry.broken.length, "run")}
            </ArenaLink>
          )}
        </div>
      ))}
      {broken.length > 1 && taskId !== undefined ? (
        <ArenaLink to={newMatch(taskId, broken, most)} className="btn-secondary">
          Repeat these {broken.length} setups, {plural(most, "run")} each ({most * broken.length} in
          total)
        </ArenaLink>
      ) : null}
    </div>
  );
}

function SetupColumn({
  contender,
  match,
  task,
}: {
  contender: Contender;
  match: ArenaMatchDetailDto;
  task: ArenaTaskSummaryDto | undefined;
}) {
  const limitMs = task === undefined ? undefined : task.time_limit_seconds * 1000;
  const { name, runs, score, passed, cost, totalCost, isTotalWhole, time, all } = contender;
  return (
    <section className="arena-column" aria-label={name}>
      <div className="arena-column-head">
        <h3>{name}</h3>
        <p className="arena-column-score">
          {score === null ? (runs === 0 ? "No result yet" : "Not tested") : formatRate(score)}
        </p>
        <dl className="arena-facts">
          {passed === null ? null : (
            <div>
              <dt>Runs passed</dt>
              <dd>{passed}</dd>
            </div>
          )}
          <div>
            <dt>Cost per run</dt>
            <dd>{orUnknown(cost, formatDollars)}</dd>
          </div>
          <div>
            <dt>Cost in total</dt>
            <dd>
              {totalCost === null || isTotalWhole ? "" : "At least "}
              {orUnknown(totalCost, formatDollars)}
            </dd>
          </div>
          <div>
            <dt>Time per run</dt>
            <dd>{orUnknown(time, formatDuration)}</dd>
          </div>
        </dl>
        {isActive(match) || task === undefined ? null : (
          <ArenaLink
            to={newMatch(match.task_id, [contender], match.repeats)}
            aria-label={`Add runs of ${name}`}
          >
            Add runs
          </ArenaLink>
        )}
      </div>
      <div className="arena-cells">
        {all.map((run) => (
          <RunCell key={run.id} run={run} limitMs={limitMs} />
        ))}
      </div>
    </section>
  );
}

/** What all runs of the task say of these setups, then what this match alone showed. */
function headlineOf(
  match: ArenaMatchDetailDto,
  contenders: readonly Contender[],
  results: ArenaResultsResponse | undefined,
  catalog: Catalog,
): { lead: string; rest: string } {
  const rows = contenders.filter(({ runs }) => runs > 0).sort(byResult);
  const hasCases = match.runs.some((run) => run.cases_total !== null);
  if (match.status === "running") {
    return {
      lead: `${match.completed_runs} of ${plural(match.total_runs, "run")} done.`,
      rest: bestLine(rows, hasCases) || "The first result is on its way.",
    };
  }
  if (isStopping(match)) {
    return {
      lead: `Stopping ${plural(match.running_runs, "run")}.`,
      rest: "Another match can start when this one has ended.",
    };
  }
  if (rows.length === 0) {
    const isBroken = match.runs.every((run) => arenaRunVerdict(run) === "broken");
    return {
      lead: isBroken ? "No run worked." : "No run finished.",
      rest: isBroken ? "This says nothing about the setups." : "",
    };
  }
  const line = bestLine(rows, hasCases, "Best score in this match");
  const group = results?.groups.find(
    (entry) => groupKey(entry) === `${match.task_id}@${match.task_version}`,
  );
  if (results === undefined || group === undefined)
    return { lead: match.status === "completed" ? "Finished." : "Ended early.", rest: line };
  const { lead, rest, label } = answerOfGroup(
    group,
    rowsOfGroup(group, catalog.recipes).filter(({ key }) => rows.some((row) => row.key === key)),
    results,
    catalog.tasks?.find(({ id }) => id === match.task_id),
  );
  if (line === "") return { lead, rest };
  if (rows.length > 1) return { lead, rest: label?.certainty === "mixed" ? rest : line };
  return {
    lead: line,
    rest: contenders.length > 1 ? "No other setup has a result in this match." : rest,
  };
}

export function MatchPage({ catalog, matches, onUnauthorized }: PageProps): ReactNode {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const loaded = useMatch(id, onUnauthorized);
  const { data: match, failure, setData } = loaded;
  // Results from before the end are without this match, so they are not asked for until then.
  const { data: results } = useResults(onUnauthorized, match !== undefined && !isActive(match));
  const back = { to: "/arena", label: "Results" };
  if (match === undefined) return <Unloaded what="match" back={back} loaded={loaded} />;

  const running = isRunning(match);
  const stopping = isStopping(match);
  const contenders = contendersOf(match, catalog.recipes);
  const { lead, rest } = headlineOf(match, contenders, results, catalog);
  const task = catalog.tasks?.find((entry) => entry.id === match.task_id);
  const took =
    match.ended_at === null ? 0 : Date.parse(match.ended_at) - Date.parse(match.started_at);
  const when = running
    ? `Started ${relativeTime(match.started_at)}`
    : `${{ completed: "Finished", cancelled: "Cancelled", interrupted: "Cut off when Holt restarted," }[match.status as Exclude<typeof match.status, "running">]} ${relativeTime(match.ended_at ?? match.started_at)}${took > 0 ? `, took ${formatDuration(took)}` : ""}`;
  return (
    <section className="arena-stack" aria-labelledby="arena-match">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-match" className="page-title">
            {taskTitle(match.task_id, catalog.tasks)}
          </h1>
          {running || stopping ? null : (
            <div className="arena-actions">
              {match.votes_open === 0 ? null : (
                <ArenaLink to={`/arena/${match.id}/vote`} className="btn-primary">
                  Compare blind ({match.votes_open})
                </ArenaLink>
              )}
              {task === undefined ? null : (
                <ArenaLink
                  to={newMatch(match.task_id, contenders, match.repeats)}
                  className={match.votes_open === 0 ? "btn-primary" : "btn-secondary"}
                >
                  Run again
                </ArenaLink>
              )}
            </div>
          )}
        </div>
        <p className="arena-meta">
          {when}
          {task === undefined ? null : (
            <>
              {" · "}
              <ArenaLink to={`/arena/tasks/${task.id}`}>See the task</ArenaLink>
            </>
          )}
        </p>
      </div>
      {running || stopping ? <StaleNotice failure={failure} /> : null}
      <div className="arena-answer" role="status">
        <h2>{lead}</h2>
        {rest === "" ? null : <p className="arena-answer-rest">{rest}</p>}
        {running ? (
          <progress
            value={match.completed_runs}
            max={match.total_runs}
            aria-label="Runs finished"
          />
        ) : stopping ? null : (
          <p className="arena-note">
            This match alone, {plural(match.repeats, "run")} each.{" "}
            <ArenaLink to={`/arena?show=${match.task_id}@${match.task_version}`}>
              See all runs of this task
            </ArenaLink>
          </p>
        )}
      </div>
      <BrokenRuns taskId={task?.id} contenders={contenders} />
      <div className="arena-grid">
        {contenders.map((contender) => (
          <SetupColumn key={contender.key} contender={contender} match={match} task={task} />
        ))}
      </div>
      <p className="arena-note">
        {running ? "You can leave this page, the match goes on. " : ""}
        {DOLLARS_NOTE}
      </p>
      {running ? (
        <ConfirmAction
          key="cancel"
          label="Cancel match"
          question="Cancel this match?"
          effect="Runs still going are stopped and do not count. Finished runs still do."
          confirm="Yes, cancel it"
          keep="Keep it running"
          fallback="Unable to cancel the match."
          onConfirm={() =>
            cancelArenaMatch(match.id, { onUnauthorized }).then((answer) => {
              setData(answer.match);
              matches.reload();
            })
          }
        />
      ) : stopping ? null : (
        <ConfirmAction
          key="delete"
          label="Delete match"
          question="Delete this match?"
          effect="Its runs, code and votes are deleted, and no longer count in the results."
          confirm="Yes, delete it"
          keep="Keep it"
          fallback="Unable to delete the match."
          onConfirm={() =>
            deleteArenaMatch(match.id, { onUnauthorized }).then(() => {
              matches.reload();
              navigate("/arena", { replace: true });
            })
          }
        />
      )}
    </section>
  );
}
