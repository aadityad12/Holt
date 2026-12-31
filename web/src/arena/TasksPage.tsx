/** `/arena/tasks` and `/arena/tasks/:id`: what the setups are given to do, and how it is judged. */
import type { ArenaTaskKind, ArenaTaskSummaryDto } from "@holt/shared";
import { useCallback, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { deleteArenaTask, fetchArenaTask } from "../api.js";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { answerOfGroup, groupKey, rowsOfGroup } from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  ConfirmAction,
  DOLLARS_NOTE,
  Loading,
  Unloaded,
  useLoad,
  useResults,
} from "./common.js";
import { formatDuration, formatRate, KINDS, plural, TIERS } from "./format.js";
import { AnswerBlock } from "./ResultsPage.js";
import { ResultTable } from "./ResultTable.js";

/** More tasks than a screen shows at once. */
const MANY = 10;

export function TasksPage({ catalog, onUnauthorized }: PageProps) {
  const [kind, setKind] = useState<ArenaTaskKind | "">("");
  const { data: results } = useResults(onUnauthorized);
  const tasks = catalog.tasks ?? [];
  const kinds = [...new Set(tasks.map((task) => task.kind))];
  const best = (task: ArenaTaskSummaryDto) => {
    const group = results?.groups.find((entry) => groupKey(entry) === `${task.id}@${task.version}`);
    return group === undefined ? undefined : rowsOfGroup(group, catalog.recipes)[0];
  };
  return (
    <div className="arena-stack">
      <div className="arena-filter">
        <p className="arena-lead">
          The same work for every setup, with the result checked the same way.
        </p>
        <ArenaLink to="/arena/tasks/new" className="btn-secondary">
          Add your own task
        </ArenaLink>
      </div>
      {tasks.length > MANY && kinds.length > 1 ? (
        <div className="arena-filter">
          <label className="arena-field">
            <span>Kind</span>
            <select
              value={kind}
              onChange={(event) => setKind(event.target.value as ArenaTaskKind | "")}
            >
              <option value="">All kinds</option>
              {kinds.map((entry) => (
                <option key={entry} value={entry}>
                  {KINDS[entry]}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {tasks.length === 0 ? (
        <p>
          {catalog.tasks === null
            ? "The tasks could not be loaded. Reload the page to try again."
            : "There are no tasks yet. Make one from a project of yours."}
        </p>
      ) : (
        <div className="arena-frame">
          <table className="arena-table arena-table--tasks">
            <thead>
              <tr>
                <th scope="col">Task</th>
                <th scope="col">Kind</th>
                <th scope="col">Size</th>
                <th scope="col">Time limit</th>
                <th scope="col">Best so far</th>
              </tr>
            </thead>
            <tbody>
              {tasks
                .filter((task) => kind === "" || task.kind === kind)
                .map((task) => {
                  const row = best(task);
                  return (
                    <tr key={task.id} className="arena-row-link">
                      <th scope="row">
                        <ArenaLink to={`/arena/tasks/${task.id}`}>{task.title}</ArenaLink>{" "}
                        {task.source === "own" ? <span className="badge">Yours</span> : null}
                        {task.summary === "" ? null : (
                          <span className="arena-note">{task.summary}</span>
                        )}
                      </th>
                      <td data-label="Kind">{KINDS[task.kind]}</td>
                      <td data-label="Size">{TIERS[task.tier]}</td>
                      <td data-label="Time limit">
                        {formatDuration(task.time_limit_seconds * 1000)}
                      </td>
                      <td data-label="Best so far">
                        {row === undefined ? (
                          <span className="arena-quiet">Not run yet</span>
                        ) : row.score === null ? (
                          <span className="arena-quiet">Judged by your votes</span>
                        ) : (
                          <>
                            <strong>{formatRate(row.score)}</strong> {row.name}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function howJudged(task: ArenaTaskSummaryDto): string {
  if (!task.has_check) {
    return "No test checks this. You compare the results without seeing which setup made them, and vote.";
  }
  const tests =
    task.cases === null ? "a check" : `${plural(task.cases, "test case")} the setup never saw`;
  return `When a setup is done, Holt runs ${tests}, offline. The result is ${
    task.cases === null ? "passed or failed" : "the share of them that pass"
  }.`;
}

export function TaskPage({ catalog, reloadCatalog, onUnauthorized }: PageProps) {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaTask(id, { signal, onUnauthorized }),
    [id, onUnauthorized],
  );
  const loaded = useLoad(load);
  const { data: results } = useResults(onUnauthorized);
  const back = { to: "/arena/tasks", label: "Tasks" };
  if (loaded.data === undefined) return <Unloaded what="task" back={back} loaded={loaded} />;

  const { task, instructions, files, skipped = 0 } = loaded.data;
  const group = results?.groups.find((entry) => groupKey(entry) === `${task.id}@${task.version}`);
  const rows = group === undefined ? [] : rowsOfGroup(group, catalog.recipes);
  return (
    <section className="arena-stack" aria-labelledby="arena-task">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-task" className="page-title">
            {task.title}
          </h1>
          <ArenaLink to={`/arena/new?task=${task.id}`} className="btn-primary">
            Run a match
          </ArenaLink>
        </div>
        <p className="arena-meta">
          {[
            KINDS[task.kind],
            TIERS[task.tier],
            `up to ${formatDuration(task.time_limit_seconds * 1000)} a run`,
            ...(task.source === "own" ? ["Yours"] : []),
          ].join(" · ")}
        </p>
        {task.summary === "" ? null : <p className="arena-lead">{task.summary}</p>}
      </div>

      <section aria-labelledby="arena-task-results">
        <h2 id="arena-task-results" className="arena-section-title">
          Results so far
        </h2>
        {results === undefined ? (
          <Loading>Loading results…</Loading>
        ) : group === undefined || rows.length === 0 ? (
          <p className="arena-quiet">No setup has run this task yet.</p>
        ) : (
          <>
            <AnswerBlock
              answer={answerOfGroup(group, rows, results, task)}
              id="arena-task-answer"
            />
            <ResultTable rows={rows} caption="Each setup’s typical run, best result first" />
            <p className="arena-note">
              {DOLLARS_NOTE}{" "}
              <ArenaLink to={`/arena?show=${groupKey(group)}`}>Compare them in Results</ArenaLink>
            </p>
          </>
        )}
      </section>

      <div className="arena-split">
        <section aria-labelledby="arena-task-text">
          <h2 id="arena-task-text" className="arena-section-title">
            What the setup is told
          </h2>
          <div className="arena-paper">
            <SafeMarkdown showHtml>{instructions}</SafeMarkdown>
          </div>
        </section>
        <aside className="arena-stack">
          <section aria-labelledby="arena-task-check">
            <h2 id="arena-task-check" className="arena-section-title">
              How it is checked
            </h2>
            <p>{howJudged(task)}</p>
          </section>
          <section aria-labelledby="arena-task-files">
            <h2 id="arena-task-files" className="arena-section-title">
              What it starts from
            </h2>
            <ul className="arena-files">
              {files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
            {skipped === 0 ? null : (
              <p className="arena-note">
                Without {plural(skipped, "link or submodule", "links and submodules")} of the
                commit, which Arena cannot copy.
              </p>
            )}
          </section>
          {task.source === "own" ? (
            <ConfirmAction
              label="Delete this task"
              question="Delete this task?"
              effect="Its matches and results stay, but it cannot be run again."
              confirm="Yes, delete it"
              keep="Keep it"
              fallback="Unable to delete the task."
              onConfirm={() =>
                deleteArenaTask(task.id, { onUnauthorized }).then(() => {
                  reloadCatalog();
                  navigate("/arena/tasks", { replace: true });
                })
              }
            />
          ) : null}
        </aside>
      </div>
    </section>
  );
}
