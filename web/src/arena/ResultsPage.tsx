/** `/arena`: what the results of a task say, its numbers, then its matches. */
import type {
  ArenaMatchesResponse,
  ArenaMatchSummaryDto,
  ArenaRankingMissingDto,
  ArenaResultsResponse,
  ArenaSetupKeyDto,
  ArenaTaskVersionResultsDto,
  ArenaWaitingMatchDto,
} from "@holt/shared";
import { Fragment, useCallback, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { fetchArenaResults, removeWaitingArenaMatch } from "../api.js";
import { LoadError } from "../components/LoadError.js";
import { relativeTime } from "../relative-time.js";
import {
  answerOf,
  answerOfGroup,
  groupKey,
  rowsOfGroup,
  rowsOfRanking,
  topRows,
  type Answer,
  type Row,
} from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  DOLLARS_NOTE,
  ErrorText,
  Fold,
  isActive,
  isStopping,
  Loading,
  refusalText,
  StaleNotice,
  UseInChat,
  useAction,
  useLoad,
  useQuery,
  useRecipeVersions,
  type AuthProps,
} from "./common.js";
import { SelectField } from "./fields.js";
import {
  DELETED_TASK,
  formatRate,
  KINDS,
  listOf,
  parseSetup,
  PHASES,
  plural,
  setupKey,
  setupNames,
  taskTitle,
  TIERS,
  type Catalog,
} from "./format.js";
import { FirstSteps } from "./FirstSteps.js";
import { ResultTable, USAGE } from "./ResultTable.js";
import { TradeoffChart } from "./TradeoffChart.js";

const FIRST_MATCHES = 10;

/** What goes on right now: "Opus 5.6 working, Codex testing the result". */
function RunningMatch({ match, catalog }: { match: ArenaMatchSummaryDto; catalog: Catalog }) {
  const names = setupNames(match.contenders, catalog.recipes);
  const now = (match.active_runs ?? []).map(
    (run) =>
      `${names.get(setupKey(run)) ?? run.recipe_id} ${run.phase === null ? "running" : PHASES[run.phase].toLowerCase()}`,
  );
  return (
    <div className="arena-strip">
      <div className="arena-strip-main">
        <strong>{taskTitle(match.task_id, catalog.tasks)}</strong>
        <span className="arena-note" role="status">
          {isStopping(match)
            ? "Stopping remaining runs…"
            : now.length === 0
              ? "Starting the next run…"
              : listOf(now)}
        </span>
      </div>
      <span className="arena-strip-progress">
        <progress value={match.completed_runs} max={match.total_runs} aria-label="Runs finished" />
        {match.completed_runs} of {plural(match.total_runs, "run")} done
      </span>
      <ArenaLink to={`/arena/${match.id}`} className="btn-secondary">
        Watch
      </ArenaLink>
    </div>
  );
}

const WHY_WAITING: Record<NonNullable<ArenaWaitingMatchDto["reason"]>, string> = {
  no_reading: "Holt has no recent reading of a limit it uses",
  no_room: "Too much of the limit is used already",
  no_estimate: "No earlier run shows how much it uses, so it cannot start by itself",
  too_big: "It may not fit in what is left",
  too_long: "It may not end before the reset",
  changed: "The task or a setup has changed. Remove it and set it up again",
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
  const { busy, error, run } = useAction();
  const strips = waiting.map((match) => {
    const title = taskTitle(match.task_id, catalog.tasks);
    return (
      <div key={match.id} className="arena-strip">
        <div className="arena-strip-main">
          <strong>{title}</strong>
          <span className="arena-note">
            Waiting for spare quota. {plural(match.setup_count, "setup")},{" "}
            {plural(match.repeats, "run")} each.
            {match.reason === null ? "" : ` ${WHY_WAITING[match.reason]}.`}
          </span>
        </div>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          aria-label={`Remove “${title}”`}
          onClick={() =>
            run(
              () => removeWaitingArenaMatch(match.id, { onUnauthorized }).then(onChange),
              "Unable to remove the match.",
            )
          }
        >
          Remove
        </button>
      </div>
    );
  });
  return (
    <section aria-label="Waiting for spare quota">
      {strips.length === 1 ? strips : <Fold label={`Waiting (${strips.length})`}>{strips}</Fold>}
      {isOn ? null : (
        <p className="arena-note">
          Automatic starts are off. <Link to="/usage/limits">Turn them on in Limits</Link>
        </p>
      )}
      <ErrorText>{error}</ErrorText>
    </section>
  );
}

/** One choice of the filter: what it is called, and what it shows. */
interface View {
  id: string;
  name: string;
  rows: Row[];
  answer?: Answer;
  hasCases: boolean;
  taskIds: readonly string[];
  /** Set for one task, whose matches are of one version of it. */
  taskVersion?: string;
  /** Runs that broke and are not in the numbers. */
  broken: number;
  /** Setups left out of a multi-task ranking because they lack one or more of its tasks. */
  missing: readonly ArenaRankingMissingDto[];
  /** How the numbers were made. */
  how: string;
}

const runsOf = ({ rows }: View): number => rows.reduce((sum, row) => sum + row.runs, 0);

function viewsOf(
  results: ArenaResultsResponse,
  catalog: Catalog,
): { kinds: View[]; tasks: View[] } {
  const taskOf = (group: ArenaTaskVersionResultsDto) =>
    catalog.tasks?.find(({ id }) => id === group.task_id);
  const isCurrent = (group: ArenaTaskVersionResultsDto) =>
    taskOf(group)?.version === group.task_version;
  const deleted = results.groups.filter(({ task_title }) => task_title === null);
  const nameless = (group: ArenaTaskVersionResultsDto) =>
    deleted.length === 1 ? DELETED_TASK : `${DELETED_TASK} ${deleted.indexOf(group) + 1}`;
  const kinds = results.rankings
    // Over one task it says less than the task itself, which has comparisons.
    .filter(({ task_ids, rows }) => task_ids.length > 1 && rows.length > 0)
    .map((ranking): View => {
      const rows = rowsOfRanking(ranking, catalog.recipes);
      return {
        id: `${ranking.kind}.${ranking.tier}`,
        name: `${KINDS[ranking.kind]}, ${TIERS[ranking.tier].toLowerCase()} (${ranking.task_ids.length} tasks)`,
        rows,
        hasCases: true,
        taskIds: ranking.task_ids,
        broken: 0,
        missing: ranking.missing,
        answer: answerOf(rows, {
          comparisons: results.groups
            .filter((group) => ranking.task_ids.includes(group.task_id) && isCurrent(group))
            .flatMap(({ comparisons }) => comparisons),
          limits: results,
          tasks: ranking.task_ids.length,
          hasCases: true,
        }),
        how: "Every task counts the same: the numbers are averages over the tasks of a typical run.",
      };
    });
  const tasks = results.groups.map((group): View & { isOld: boolean } => {
    const task = taskOf(group);
    const isOld = task !== undefined && !isCurrent(group);
    const rows = rowsOfGroup(group, catalog.recipes);
    return {
      id: groupKey(group),
      name: `${group.task_title ?? nameless(group)}${isOld ? ` (before it changed, ${group.task_version.slice(0, 6)})` : ""}`,
      rows,
      answer: answerOfGroup(group, rows, results, task),
      hasCases: task === undefined || task.cases !== null,
      taskIds: [group.task_id],
      taskVersion: group.task_version,
      broken: group.excluded.broken,
      missing: [],
      how: "Tests passed is the average over the runs. Cost, time and usage are those of the middle run.",
      isOld,
    };
  });
  return {
    kinds: kinds.sort((a, b) => runsOf(b) - runsOf(a)),
    tasks: tasks
      .filter(({ rows }) => rows.length > 0)
      .sort((a, b) => Number(a.isOld) - Number(b.isOld) || runsOf(b) - runsOf(a)),
  };
}

/** One quiet line under a ranking naming setups left out and linking directly to fill each gap. */
function MissingSetups({
  missing,
  catalog,
}: {
  missing: readonly ArenaRankingMissingDto[];
  catalog: Catalog;
}) {
  if (missing.length === 0) return null;
  const names = setupNames(missing, catalog.recipes);
  // Group setups that share the exact same missing tasks so one match link covers them together.
  const groups = new Map<string, ArenaRankingMissingDto[]>();
  for (const entry of missing) {
    const key = entry.missing_task_ids.join("\0");
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [entry]);
    else list.push(entry);
  }
  const gapPath = (taskId: string, setups: readonly ArenaRankingMissingDto[]) =>
    `/arena/new?${new URLSearchParams([
      ["task", taskId],
      ...setups.map((setup) => ["setup", setupKey(setup)]),
    ]).toString()}`;
  const entries = [...groups.values()];
  return (
    <p className="arena-note arena-missing">
      Not ranked:{" "}
      {entries.map((setups, groupIndex) => {
        const who = listOf(setups.map((setup) => names.get(setupKey(setup))!));
        const taskIds = setups[0]!.missing_task_ids;
        return (
          <Fragment key={setups.map(setupKey).join(",")}>
            {groupIndex === 0 ? null : ", "}
            {who} (
            {taskIds.map((taskId, taskIndex) => {
              const title = taskTitle(taskId, catalog.tasks);
              const available = catalog.tasks?.some((task) => task.id === taskId) ?? true;
              return (
                <Fragment key={taskId}>
                  {taskIndex === 0 ? null : ", "}
                  {available ? (
                    <ArenaLink to={gapPath(taskId, setups)}>run {title}</ArenaLink>
                  ) : (
                    `missing ${title}`
                  )}
                </Fragment>
              );
            })}
            )
          </Fragment>
        );
      })}
      .
    </p>
  );
}

function AnswerBlock({
  answer: { lead, label },
  id,
  action,
}: {
  answer: Answer;
  id: string;
  action?: ReactNode;
}) {
  return (
    <div className="arena-answer">
      <h2 id={id}>{lead}</h2>
      {label === undefined ? null : (
        <Fold label={label.text}>
          <p className="arena-note">{label.why}</p>
        </Fold>
      )}
      {action}
    </div>
  );
}

/** A setup's result in a match; empty where nothing grades it. */
function contenderText(entry: ArenaMatchSummaryDto["contenders"][number]): string {
  if (entry.score !== null) return formatRate(entry.score);
  if (entry.counted_runs > 0) return `${entry.passed_runs} of ${entry.counted_runs} passed`;
  return entry.ungraded_runs > 0 ? "" : "no result";
}

function MatchList({
  matches,
  hasTask,
  catalog,
}: {
  matches: readonly ArenaMatchSummaryDto[];
  /** Whether the matches are of more than one task. */
  hasTask: boolean;
  catalog: Catalog;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? matches : matches.slice(0, FIRST_MATCHES);
  return (
    <>
      <div className="arena-frame">
        <table className="arena-table">
          <thead>
            <tr>
              <th scope="col">{hasTask ? "Task" : "When"}</th>
              <th scope="col">Setups</th>
              {hasTask ? <th scope="col">When</th> : null}
            </tr>
          </thead>
          <tbody>
            {shown.map((match) => {
              const names = setupNames(match.contenders, catalog.recipes);
              const broken = match.contenders.reduce((sum, entry) => sum + entry.broken_runs, 0);
              const when = relativeTime(match.ended_at ?? match.started_at);
              const problems = [
                ...(match.status === "cancelled" ? ["Cancelled"] : []),
                ...(match.status === "interrupted" ? ["Interrupted"] : []),
                ...(broken === 0 ? [] : [plural(broken, "broken run")]),
              ];
              return (
                <tr key={match.id} className="arena-row-link">
                  <th scope="row">
                    <ArenaLink to={`/arena/${match.id}`}>
                      {hasTask ? taskTitle(match.task_id, catalog.tasks) : when}
                    </ArenaLink>
                  </th>
                  <td>
                    <ul className="arena-inline">
                      {match.contenders.map((entry) => (
                        <li key={setupKey(entry)}>
                          {names.get(setupKey(entry))} <strong>{contenderText(entry)}</strong>
                        </li>
                      ))}
                      {problems.length === 0 ? null : (
                        <li className="arena-broken">{problems.join(", ")}</li>
                      )}
                    </ul>
                  </td>
                  {hasTask ? <td className="arena-quiet arena-when">{when}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {shown.length < matches.length ? (
        <button type="button" className="btn-secondary" onClick={() => setAll(true)}>
          Show all {matches.length}
        </button>
      ) : null}
    </>
  );
}

/** One task, or one kind of task: what its results say, its numbers and its matches. */
function Results({
  results,
  matches,
  catalog,
  onUnauthorized,
}: AuthProps & {
  results: ArenaResultsResponse;
  /** Those that have ended, the latest first. */
  matches: readonly ArenaMatchSummaryDto[];
  catalog: Catalog;
}) {
  const [query, change] = useQuery();
  const { kinds, tasks } = viewsOf(results, catalog);
  const known = [...tasks, ...kinds];
  const versionOf = (match: ArenaMatchSummaryDto) => `${match.task_id}@${match.task_version}`;
  const latest = matches.map(versionOf).find((id) => known.some((entry) => entry.id === id));
  const asked = query.get("show") ?? latest ?? known[0]?.id ?? versionOf(matches[0]!);
  const [taskId = "", taskVersion] = asked.split("@");
  const view: View = known.find(({ id }) => id === asked) ?? {
    id: asked,
    name: taskVersion === undefined ? "Task type" : taskTitle(taskId, catalog.tasks),
    rows: [],
    hasCases: true,
    taskIds: [taskId],
    ...(taskVersion === undefined ? {} : { taskVersion }),
    broken: 0,
    missing: [],
    how: "",
  };
  const top = topRows(view.rows);
  const topRefs = top.flatMap((row): ArenaSetupKeyDto[] => {
    const parsed = parseSetup(row.key);
    return parsed?.recipe_version === undefined
      ? []
      : [{ recipe_id: parsed.recipe_id, recipe_version: parsed.recipe_version }];
  });
  const { versions } = useRecipeVersions(topRefs, catalog.recipes, onUnauthorized);
  const isAll = query.get("matches") === "all";
  const own = matches.filter(
    (match) =>
      view.taskIds.includes(match.task_id) &&
      (view.taskVersion ?? match.task_version) === match.task_version,
  );
  const options = (views: readonly View[]) =>
    views.map(({ id, name }) => (
      <option key={id} value={id}>
        {name}
      </option>
    ));
  const listed = known.includes(view) ? tasks : [view, ...tasks];
  return (
    <>
      <section className="arena-results" aria-labelledby="arena-answer">
        <div className="arena-filter">
          <SelectField
            label="Results for"
            value={view.id}
            onChange={(show) => change({ show, matches: undefined })}
          >
            {kinds.length === 0 ? (
              options(listed)
            ) : (
              <>
                <optgroup label="Tasks">{options(listed)}</optgroup>
                <optgroup label="Task types">{options(kinds)}</optgroup>
              </>
            )}
          </SelectField>
          {view.taskIds.length === 1 && catalog.tasks?.some(({ id }) => id === view.taskIds[0]) ? (
            <ArenaLink to={`/arena/tasks/${view.taskIds[0]}`}>See the task</ArenaLink>
          ) : null}
        </div>
        {view.answer === undefined ? (
          <p id="arena-answer">No completed results for this task yet.</p>
        ) : (
          <>
            <AnswerBlock
              answer={view.answer}
              id="arena-answer"
              action={
                <UseInChat
                  setups={top.map((row) => ({
                    key: row.key,
                    name: row.name,
                    recipe: versions.get(row.key),
                  }))}
                  providers={catalog.providers}
                />
              }
            />
            <ResultTable
              rows={view.rows}
              hasCases={view.hasCases}
              caption="Each setup’s typical run, best result first"
            />
            <MissingSetups missing={view.missing} catalog={catalog} />
            {view.broken === 0 ? null : (
              <p className="arena-note">{plural(view.broken, "broken run")} excluded.</p>
            )}
            <div className="arena-folds">
              <TradeoffChart rows={view.rows} />
              <Fold label="Usage details">
                <ResultTable
                  rows={view.rows}
                  columns={USAGE}
                  caption="What a typical run used of tokens and limits"
                />
              </Fold>
              <Fold label="How these results are calculated">
                <p className="arena-note">
                  {view.how} Broken and cancelled runs do not count. {DOLLARS_NOTE}
                </p>
              </Fold>
            </div>
          </>
        )}
      </section>
      <section aria-labelledby="arena-matches">
        <div className="arena-head">
          <h2 id="arena-matches" className="arena-section-title">
            {isAll ? "All matches" : "Matches"}
          </h2>
          {own.length === matches.length ? null : (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => change({ matches: isAll ? undefined : "all" })}
            >
              {isAll ? "Only these results" : `All matches (${matches.length})`}
            </button>
          )}
        </div>
        {isAll || own.length > 0 ? (
          <MatchList
            key={isAll ? "all" : view.id}
            matches={isAll ? matches : own}
            hasTask={isAll || view.taskVersion === undefined}
            catalog={catalog}
          />
        ) : (
          <p className="arena-quiet">No match has ended.</p>
        )}
      </section>
    </>
  );
}

export function ResultsPage({ catalog, matches: list, onUnauthorized }: PageProps) {
  const matches = list.data?.matches;
  // Results change only when another run has ended.
  const done = matches?.reduce((sum, match) => sum + match.completed_runs, 0);
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaResults({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const results = useLoad(load);
  const { reload } = results;
  const [seen, setSeen] = useState(done);
  if (seen !== done) {
    setSeen(done);
    if (seen !== undefined) reload();
  }

  if (matches === undefined) {
    return list.failure === undefined ? (
      <Loading>Loading results…</Loading>
    ) : (
      <LoadError
        message={refusalText(list.failure, "Unable to load the matches.")}
        onRetry={list.reload}
      />
    );
  }
  const waiting = list.data?.waiting ?? [];
  const ended = matches.filter((match) => !isActive(match));
  const running = matches.find(isActive);
  return (
    <div className="arena-stack">
      <StaleNotice failure={list.failure} />
      {running === undefined ? null : <RunningMatch match={running} catalog={catalog} />}
      {waiting.length === 0 ? null : (
        <WaitingMatches
          waiting={waiting}
          isOn={list.data?.leftover === true}
          catalog={catalog}
          onUnauthorized={onUnauthorized}
          onChange={list.setData}
        />
      )}
      {matches.length === 0 ? (
        <FirstSteps catalog={catalog} />
      ) : (
        <>
          {results.failure === undefined ? null : (
            <LoadError
              message={
                results.data === undefined
                  ? refusalText(results.failure, "Unable to load the results.")
                  : "Couldn’t refresh the results. These are from before."
              }
              onRetry={reload}
            />
          )}
          {results.data !== undefined ? (
            ended.length === 0 ? null : (
              <Results
                results={results.data}
                matches={ended}
                catalog={catalog}
                onUnauthorized={onUnauthorized}
              />
            )
          ) : results.failure === undefined ? (
            <Loading>Loading results…</Loading>
          ) : null}
        </>
      )}
    </div>
  );
}
