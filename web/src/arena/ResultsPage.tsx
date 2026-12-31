/** `/arena`: which setup to use and what it costs, then every match. */
import type {
  ArenaMatchesResponse,
  ArenaMatchSummaryDto,
  ArenaResultsResponse,
  ArenaTaskVersionResultsDto,
  ArenaWaitingMatchDto,
} from "@holt/shared";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { removeWaitingArenaMatch } from "../api.js";
import { CheckIcon } from "../components/icons.js";
import { LoadError } from "../components/LoadError.js";
import { relativeTime } from "../relative-time.js";
import {
  answerOf,
  answerOfGroup,
  groupKey,
  rowsOfGroup,
  rowsOfRanking,
  type Answer,
  type Row,
} from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  DOLLARS_NOTE,
  ErrorText,
  isActive,
  isStopping,
  Loading,
  refusalText,
  StaleNotice,
  useAction,
  useMatch,
  useResults,
  type AuthProps,
} from "./common.js";
import {
  DELETED_TASK,
  formatRate,
  KINDS,
  listOf,
  PHASES,
  plural,
  setupKey,
  setupNames,
  taskTitle,
  TIERS,
  type Catalog,
} from "./format.js";
import { ResultTable } from "./ResultTable.js";
import { TradeoffChart } from "./TradeoffChart.js";

const FIRST_MATCHES = 10;

/** What goes on right now: "Opus 5.6 working, Codex testing the result". */
function RunningMatch({
  match,
  catalog,
  onUnauthorized,
}: AuthProps & { match: ArenaMatchSummaryDto; catalog: Catalog }) {
  const { id } = match;
  const { data } = useMatch(id, onUnauthorized);
  const names = setupNames(match.contenders, catalog.recipes);
  const now = (data?.runs ?? [])
    .filter((run) => run.status === "running")
    .map(
      (run) =>
        `${names.get(setupKey(run)) ?? run.recipe_id} ${run.phase === null ? "running" : PHASES[run.phase].toLowerCase()}`,
    );
  return (
    <div className="arena-strip">
      <div className="arena-strip-main">
        <ArenaLink to={`/arena/${id}`}>{taskTitle(match.task_id, catalog.tasks)}</ArenaLink>
        <span className="arena-note" role="status">
          {isStopping(match)
            ? "Stopping. Another match can start when it has ended."
            : now.length === 0
              ? "Between two runs"
              : listOf(now)}
        </span>
      </div>
      <span className="arena-strip-progress">
        <progress value={match.completed_runs} max={match.total_runs} aria-label="Runs finished" />
        {match.completed_runs} of {plural(match.total_runs, "run")} done
      </span>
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
  return (
    <section aria-label="Waiting for left over quota">
      {waiting.map((match) => {
        const title = taskTitle(match.task_id, catalog.tasks);
        return (
          <div key={match.id} className="arena-strip">
            <div className="arena-strip-main">
              <strong>{title}</strong>
              <span className="arena-note">
                Waits for left over quota. {plural(match.setup_count, "setup")},{" "}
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
      })}
      {isOn ? null : (
        <p className="arena-note">
          Nothing starts by itself while using left over quota is off.{" "}
          <Link to="/usage/limits">Turn it on in Limits</Link>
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
  answer: Answer;
  /** What is not in the numbers, and why. */
  leftOut: string[];
  taskId?: string;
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
  const named = new Map(
    results.groups.flatMap(({ setups }) => setups.map((setup) => [setupKey(setup), setup])),
  );
  const kinds = results.rankings
    // Over one task it says less than the task itself, which has comparisons.
    .filter(({ task_ids, rows }) => task_ids.length > 1 && rows.length > 0)
    .map((ranking): View => {
      const rows = rowsOfRanking(ranking, catalog.recipes);
      const missing = [
        ...setupNames(
          ranking.missing.map((setup) => named.get(setupKey(setup)) ?? setup),
          catalog.recipes,
        ).values(),
      ];
      return {
        id: `${ranking.kind}.${ranking.tier}`,
        name: `${KINDS[ranking.kind]}, ${TIERS[ranking.tier].toLowerCase()} (${ranking.task_ids.length} tasks)`,
        rows,
        answer: answerOf(rows, {
          comparisons: results.groups
            .filter((group) => ranking.task_ids.includes(group.task_id) && isCurrent(group))
            .flatMap(({ comparisons }) => comparisons),
          limits: results,
          tasks: ranking.task_ids.length,
          hasCases: true,
        }),
        leftOut:
          missing.length === 0
            ? []
            : [
                `${listOf(missing)} ${missing.length === 1 ? "has" : "have"} not run all of these tasks.`,
              ],
      };
    });
  const tasks = results.groups.map((group): View & { isOld: boolean } => {
    const task = taskOf(group);
    const isOld = task !== undefined && !isCurrent(group);
    const rows = rowsOfGroup(group, catalog.recipes);
    const { broken } = group.excluded;
    return {
      id: groupKey(group),
      name: `${group.task_title ?? nameless(group)}${isOld ? ` (before it changed, ${group.task_version.slice(0, 6)})` : ""}`,
      rows,
      answer: answerOfGroup(group, rows, results, task),
      leftOut:
        broken === 0
          ? []
          : [`${plural(broken, "broken run")} ${broken === 1 ? "does" : "do"} not count.`],
      isOld,
      ...(task === undefined ? {} : { taskId: task.id }),
    };
  });
  return {
    kinds: kinds.sort((a, b) => runsOf(b) - runsOf(a)),
    tasks: tasks
      .filter(({ rows }) => rows.length > 0)
      .sort((a, b) => Number(a.isOld) - Number(b.isOld) || runsOf(b) - runsOf(a)),
  };
}

export function AnswerBlock({ answer, id }: { answer: Answer; id: string }) {
  const { label } = answer;
  return (
    <div className="arena-answer">
      <h2 id={id}>{answer.lead}</h2>
      {answer.rest === "" ? null : <p className="arena-answer-rest">{answer.rest}</p>}
      {label === undefined ? null : (
        <details className="arena-certainty" data-certainty={label.certainty}>
          <summary>{label.text}</summary>
          <p>{label.why}</p>
        </details>
      )}
    </div>
  );
}

function Results({ results, catalog }: { results: ArenaResultsResponse; catalog: Catalog }) {
  const [params, setParams] = useSearchParams();
  const [active, setActive] = useState<string>();
  const { kinds, tasks } = viewsOf(results, catalog);
  const asked = params.get("show");
  const view = [...kinds, ...tasks].find(({ id }) => id === asked) ?? kinds[0] ?? tasks[0];
  if (view === undefined) return null;
  return (
    <section className="arena-results" aria-labelledby="arena-answer">
      <div className="arena-filter">
        <label className="arena-field">
          <span>Show results for</span>
          <select
            value={view.id}
            onChange={(event) => {
              setActive(undefined);
              setParams({ show: event.target.value }, { replace: true });
            }}
          >
            {kinds.length === 0 ? null : (
              <optgroup label="A kind of task">
                {kinds.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="One task">
              {tasks.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {view.taskId === undefined ? null : (
          <ArenaLink to={`/arena/tasks/${view.taskId}`}>See the task</ArenaLink>
        )}
      </div>
      <AnswerBlock answer={view.answer} id="arena-answer" />
      {view.rows.some(({ score }) => score !== null) ? (
        <TradeoffChart rows={view.rows} active={active} onActive={setActive} />
      ) : null}
      <ResultTable
        rows={view.rows}
        caption="Each setup’s typical run, best result first"
        active={active}
        onActive={setActive}
      />
      <p className="arena-note">
        Numbers are for a typical run. {DOLLARS_NOTE} {view.leftOut.join(" ")}
      </p>
    </section>
  );
}

/** A setup's result in a match; empty where only votes judge it or it may still come. */
function contenderText(
  entry: ArenaMatchSummaryDto["contenders"][number],
  { status }: ArenaMatchSummaryDto,
): string {
  if (entry.score !== null) return formatRate(entry.score);
  if (entry.counted_runs > 0) return `${entry.passed_runs} of ${entry.counted_runs} passed`;
  return entry.ungraded_runs > 0 || status === "running" ? "" : "no result";
}

const STATES: Record<ArenaMatchSummaryDto["status"], string> = {
  running: "Running",
  completed: "Finished",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

function MatchList({
  matches,
  catalog,
}: {
  matches: readonly ArenaMatchSummaryDto[];
  catalog: Catalog;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? matches : matches.slice(0, FIRST_MATCHES);
  return (
    <section aria-labelledby="arena-matches">
      <h2 id="arena-matches" className="arena-section-title">
        Matches
      </h2>
      <div className="arena-frame">
        <table className="arena-table">
          <thead>
            <tr>
              <th scope="col">Task</th>
              <th scope="col">Results</th>
              <th scope="col">When</th>
              <th scope="col">State</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((match) => {
              const names = setupNames(match.contenders, catalog.recipes);
              const broken = match.contenders.reduce((sum, entry) => sum + entry.broken_runs, 0);
              return (
                <tr key={match.id} className="arena-row-link">
                  <th scope="row">
                    <ArenaLink to={`/arena/${match.id}`}>
                      {taskTitle(match.task_id, catalog.tasks)}
                    </ArenaLink>
                  </th>
                  <td>
                    <ul className="arena-inline">
                      {match.contenders.map((entry) => (
                        <li key={setupKey(entry)}>
                          {names.get(setupKey(entry))}{" "}
                          <strong>{contenderText(entry, match)}</strong>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className="arena-quiet arena-when">
                    {relativeTime(match.ended_at ?? match.started_at)}
                  </td>
                  <td>
                    <span className="arena-quiet" data-status={match.status}>
                      {isStopping(match) ? "Stopping" : STATES[match.status]}
                    </span>
                    {broken === 0 ? null : (
                      <span className="arena-broken">{plural(broken, "broken run")}</span>
                    )}
                    {match.votes_open === 0 ? null : (
                      <span className="arena-quiet">{plural(match.votes_open, "vote")} open</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {shown.length < matches.length ? (
        <button type="button" className="btn-secondary" onClick={() => setAll(true)}>
          Show all {matches.length} matches
        </button>
      ) : null}
    </section>
  );
}

/** Before the first match: what there is, and what is next. */
function FirstSteps({ catalog }: { catalog: Catalog }) {
  const setups = catalog.recipes?.length ?? 0;
  const tasks = catalog.tasks?.length ?? 0;
  const steps = [
    {
      isDone: setups >= 2,
      title: "Two setups to compare",
      text:
        setups === 0
          ? "A setup is a model, how hard it thinks, and any extra instructions."
          : setups === 1
            ? `You have one: ${catalog.recipes![0]!.name}.`
            : `You have ${setups}.`,
      to: "/arena/setups/new",
      action: "Add a setup",
    },
    {
      isDone: tasks > 0,
      title: "A task with a known result",
      text:
        tasks === 0
          ? "No tasks came with this Holt. Make one from your own work."
          : `${plural(tasks, "task")} to choose from. You can add your own.`,
      to: tasks === 0 ? "/arena/tasks/new" : "/arena/tasks",
      action: tasks === 0 ? "Add a task" : "See the tasks",
    },
    {
      isDone: false,
      title: "Start a match",
      text: "Each setup does the task alone, then tests it never saw check the result. You see the cost first.",
      to: "/arena/new",
      action: "Set up a match",
    },
  ];
  const next = steps.findIndex(({ isDone }) => !isDone);
  return (
    <section aria-labelledby="arena-first">
      <h2 id="arena-first" className="arena-section-title">
        Find out which setup does your work best, and for how much
      </h2>
      <ol className="arena-steps">
        {steps.map(({ isDone, title, text, to, action }, index) => (
          <li key={title} data-done={isDone}>
            <span className="arena-step-mark" aria-hidden="true">
              {isDone ? <CheckIcon /> : index + 1}
            </span>
            <div>
              <strong>
                {title}
                {isDone ? <span className="visually-hidden"> (done)</span> : null}
              </strong>
              <p className="arena-note">{text}</p>
            </div>
            <ArenaLink to={to} className={index === next ? "btn-primary" : "btn-secondary"}>
              {action}
            </ArenaLink>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function ResultsPage({ catalog, matches: list, onUnauthorized }: PageProps) {
  const matches = list.data?.matches;
  // Results change only when another run has ended.
  const ended = matches?.reduce((sum, match) => sum + match.completed_runs, 0);
  const results = useResults(onUnauthorized);
  const { reload } = results;
  const [seen, setSeen] = useState(ended);
  if (seen !== ended) {
    setSeen(ended);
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
  const running = matches.find(isActive);
  return (
    <div className="arena-stack">
      <StaleNotice failure={list.failure} />
      {running === undefined ? null : (
        <RunningMatch match={running} catalog={catalog} onUnauthorized={onUnauthorized} />
      )}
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
          {results.data !== undefined ? (
            <Results results={results.data} catalog={catalog} />
          ) : results.failure === undefined ? (
            <Loading>Loading results…</Loading>
          ) : (
            <LoadError
              message={refusalText(results.failure, "Unable to load the results.")}
              onRetry={reload}
            />
          )}
          <MatchList matches={matches} catalog={catalog} />
        </>
      )}
    </div>
  );
}
