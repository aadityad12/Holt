/** `/arena/:id`: one match, how its setups did and what they made. */
import type { ArenaRunDto, ArenaTaskSummaryDto } from "@holt/shared";
import type { ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { cancelArenaMatch, deleteArenaMatch } from "../api/arena.js";
import { relativeTime } from "../relative-time.js";
import {
  byResult,
  contendersOf,
  earlyLabel,
  heldBackText,
  observed,
  topRows,
  type Contender,
} from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  ChoiceMenu,
  ConfirmAction,
  DOLLARS_NOTE,
  Fold,
  isRunning,
  isStopping,
  StaleNotice,
  Unloaded,
  UseInChat,
  useMatch,
  useRecipeVersions,
} from "./common.js";
import { Comparison } from "./Comparison.js";
import { differenceOf } from "./difference.js";
import {
  failureText,
  formatDollars,
  formatDuration,
  PHASES,
  plural,
  runCost,
  taskTitle,
  variationPath,
} from "./format.js";
import { ResultTable, USAGE } from "./ResultTable.js";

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
  contenders: readonly Contender[];
}) {
  const broken = contenders.filter((entry) => entry.broken.length > 0);
  if (broken.length === 0) return null;
  return (
    <div className="arena-notice">
      {broken.map((entry) => {
        const count = plural(entry.broken.length, "run");
        return (
          <div key={entry.key} className="arena-notice-row">
            <p>
              <strong>
                {entry.name}
                {entry.broken.length === entry.all.length
                  ? ` couldn’t run. ${count} excluded.`
                  : `: ${count} broke and ${entry.broken.length === 1 ? "is" : "are"} excluded.`}
              </strong>{" "}
              {[...new Set(entry.broken.map((run) => failureText(run.failure)))].join(" ")}
            </p>
            {taskId === undefined ? null : (
              <ArenaLink
                to={newMatch(taskId, [entry], entry.broken.length)}
                className="btn-secondary"
                aria-label={`Retry ${count} of ${entry.name}`}
              >
                Retry {count}
              </ArenaLink>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Who works on what now, and for how long. */
function ActiveRuns({
  contenders,
  task,
}: {
  contenders: readonly Contender[];
  task: ArenaTaskSummaryDto | undefined;
}) {
  const going = contenders.flatMap(({ name, all }) =>
    all.filter((run) => run.status === "running").map((run) => ({ name, run, of: all.length })),
  );
  return going.length === 0 ? (
    <p>Starting the next run…</p>
  ) : (
    <ul className="arena-active">
      {going.map(({ name, run, of }) => {
        const elapsed =
          run.started_at === null ? null : Math.max(0, Date.now() - Date.parse(run.started_at));
        // The limit is on the setup's own work, not on testing what it left.
        const limit =
          run.phase === "checking" || task === undefined ? null : task.time_limit_seconds * 1000;
        return (
          <li key={run.id}>
            <strong>{name}</strong>
            {of === 1 ? "" : `, run ${run.repeat_number}`}
            <span className="arena-quiet">
              {" · "}
              {run.phase === null ? "Running" : PHASES[run.phase]}
              {elapsed === null
                ? ""
                : ` · ${formatDuration(elapsed)}${limit === null ? "" : ` of ${formatDuration(limit)}`}`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** What the runs cost together, as far as it is known. */
function totalCost(runs: readonly ArenaRunDto[]): string {
  const known = runs.map(runCost).filter((cost) => cost !== null);
  const isWhole = runs.every(
    (run) =>
      run.started_at === null ||
      run.failure === "not_ready" ||
      (runCost(run) !== null && run.usage.unpriced_events === 0),
  );
  return known.length === 0
    ? "Unknown"
    : `${isWhole ? "" : "At least "}${formatDollars(known.reduce((sum, cost) => sum + cost, 0))}`;
}

const ENDED = {
  running: "Stopping, started",
  completed: "Finished",
  cancelled: "Cancelled",
  interrupted: "Cut off when Holt restarted,",
};

export function MatchPage({ catalog, onUnauthorized }: PageProps): ReactNode {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const loaded = useMatch(id, onUnauthorized);
  const { data: match, failure, setData } = loaded;
  const contenderRefs =
    match?.contenders.map(({ recipe_id, recipe_version }) => ({ recipe_id, recipe_version })) ?? [];
  const { versions } = useRecipeVersions(contenderRefs, catalog.recipes, onUnauthorized);
  const back = { to: "/arena", label: "Results" };
  if (match === undefined) return <Unloaded what="match" back={back} loaded={loaded} />;

  const running = isRunning(match);
  const stopping = isStopping(match);
  const contenders = contendersOf(match, catalog.recipes);
  const [one, two] = contenders.map(({ key }) => versions.get(key));
  const difference = contenders.length === 2 && one && two ? differenceOf(one, two) : null;
  const rows = contenders.filter(({ runs }) => runs > 0);
  const hasCases = match.runs.some((run) => run.cases_total !== null);
  const task = catalog.tasks?.find((entry) => entry.id === match.task_id);
  const top = topRows(rows.length > 0 ? rows : contenders);
  const varyChoices = top.filter((entry) => {
    const first = entry.all[0];
    return (
      first !== undefined &&
      catalog.recipes?.some((recipe) => recipe.id === first.recipe_id) === true
    );
  });
  const isOver = !running && !stopping;
  const early = isOver ? earlyLabel(rows) : undefined;
  const heldBack = isOver ? heldBackText(rows) : "";
  const took =
    match.ended_at === null ? 0 : Date.parse(match.ended_at) - Date.parse(match.started_at);
  const lead = running
    ? `${match.completed_runs} of ${plural(match.total_runs, "run")} done.`
    : stopping
      ? "Stopping remaining runs…"
      : rows.length === 0
        ? "No results to compare."
        : observed([...rows].sort(byResult), hasCases) ||
          `No automated check.${rows.length > 1 ? " Compare the work below." : ""}`;
  return (
    <section className="arena-stack" aria-labelledby="arena-match">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-match" className="page-title">
            {taskTitle(match.task_id, catalog.tasks)}
          </h1>
          {!isOver || task === undefined ? null : (
            <div className="arena-actions">
              {varyChoices.length === 1 ? (
                <ArenaLink
                  to={variationPath(varyChoices[0]!.all[0]!, task.id)}
                  className="btn-secondary"
                >
                  Compare a variation
                </ArenaLink>
              ) : varyChoices.length > 1 ? (
                <ChoiceMenu
                  label="Compare a variation"
                  align="right"
                  items={varyChoices.map((entry) => ({
                    key: entry.key,
                    label: entry.name,
                    to: variationPath(entry.all[0]!, task.id),
                  }))}
                />
              ) : null}
              <ArenaLink to={newMatch(task.id, contenders, match.repeats)} className="btn-primary">
                Run again
              </ArenaLink>
            </div>
          )}
        </div>
        <p className="arena-meta">
          {running
            ? `Started ${relativeTime(match.started_at)}`
            : `${ENDED[match.status]} ${relativeTime(match.ended_at ?? match.started_at)}`}
          {task === undefined ? null : (
            <>
              {" · "}
              <ArenaLink to={`/arena/tasks/${task.id}`}>See the task</ArenaLink>
            </>
          )}
        </p>
      </div>
      {isOver ? null : <StaleNotice failure={failure} />}
      <div className="arena-answer">
        <div role="status">
          <h2>{lead}</h2>
        </div>
        {heldBack === "" ? null : <p>{heldBack}</p>}
        {early === undefined ? null : (
          <Fold label={early.text}>
            <p className="arena-note">{early.why}</p>
          </Fold>
        )}
        {difference === null ? null : <p className="arena-difference">{difference}</p>}
        {!isOver || rows.length === 0 ? null : (
          <UseInChat
            setups={top.map((entry) => ({
              key: entry.key,
              name: entry.name,
              recipe: versions.get(entry.key),
            }))}
            providers={catalog.providers}
          />
        )}
        {running ? (
          <>
            <progress
              value={match.completed_runs}
              max={match.total_runs}
              aria-label="Runs finished"
            />
            <ActiveRuns contenders={contenders} task={task} />
            <ConfirmAction
              label="Cancel match"
              question="Cancel this match?"
              effect="Runs still going are stopped and do not count. Finished runs still do."
              confirm="Yes, cancel it"
              keep="Keep it running"
              fallback="Unable to cancel the match."
              onConfirm={() =>
                cancelArenaMatch(match.id, { onUnauthorized }).then((answer) => {
                  setData(answer.match);
                })
              }
            />
          </>
        ) : null}
      </div>
      <BrokenRuns taskId={task?.id} contenders={contenders} />
      {rows.length === 0 || (contenders.length === 1 && match.repeats === 1) ? null : (
        <ResultTable
          rows={contenders}
          hasCases={hasCases}
          caption="Each setup’s typical run in this match"
        />
      )}
      {match.runs.some((run) => run.has_evidence || run.ended_at !== null) ? (
        <Comparison
          match={match}
          contenders={contenders}
          task={task}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      {!isOver ? null : (
        <Fold label="Match details">
          <dl className="arena-facts">
            <div>
              <dt>Total API cost</dt>
              <dd>{totalCost(match.runs)}</dd>
            </div>
            {took > 0 ? (
              <div>
                <dt>Time from start to end</dt>
                <dd>{formatDuration(took)}</dd>
              </div>
            ) : null}
          </dl>
          {rows.length === 0 ? null : (
            <ResultTable
              rows={rows}
              columns={USAGE}
              caption="What a typical run used of tokens and limits"
            />
          )}
          <p className="arena-note">{DOLLARS_NOTE}</p>
          <ConfirmAction
            label="Delete match"
            question="Delete this match?"
            effect="This deletes the runs and their saved work. Usage records remain."
            confirm="Yes, delete it"
            keep="Keep it"
            fallback="Unable to delete the match."
            onConfirm={() =>
              deleteArenaMatch(match.id, { onUnauthorized }).then(() =>
                navigate("/arena", { replace: true }),
              )
            }
          />
        </Fold>
      )}
    </section>
  );
}
