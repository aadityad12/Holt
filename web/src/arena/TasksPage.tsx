/** `/arena/tasks` and `/arena/tasks/:id`: what the setups are given to do, and how it is judged. */
import type { ArenaMatchesResponse, ArenaTaskKind, ArenaTaskSummaryDto } from "@holt/shared";
import { lazy, Suspense, useCallback, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { deleteArenaTask, fetchArenaTask } from "../api.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  ConfirmAction,
  Fold,
  isActive,
  Loading,
  Unloaded,
  useLoad,
  type Loaded,
} from "./common.js";
import { formatDuration, inOrder, KINDS, plural, TIERS } from "./format.js";

/** With its own parser, which no other page of Arena needs. */
const SafeMarkdown = lazy(() =>
  import("../components/SafeMarkdown.js").then((module) => ({ default: module.SafeMarkdown })),
);

/** More tasks than a screen shows at once. */
const MANY = 10;

export function TasksPage({ catalog }: PageProps) {
  const [kind, setKind] = useState<ArenaTaskKind | "">("");
  if (catalog.tasks === null)
    return <p>The tasks could not be loaded. Reload the page to try again.</p>;
  const tasks = inOrder(catalog.tasks);
  const kinds = [...new Set(tasks.map((task) => task.kind))];
  return (
    <div className="arena-stack">
      <div className="arena-toolbar">
        {tasks.length > MANY && kinds.length > 1 ? (
          <select
            aria-label="Kind"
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
        ) : null}
        <ArenaLink to="/arena/tasks/new" className="btn-secondary">
          New task
        </ArenaLink>
      </div>
      {tasks.length === 0 ? (
        <p>Create a task from a project.</p>
      ) : (
        <div className="arena-frame">
          <table className="arena-table arena-table--tasks">
            <thead>
              <tr>
                <th scope="col">Task</th>
                <th scope="col">Kind</th>
                <th scope="col">Size</th>
                <th scope="col">Time limit</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tasks
                .filter((task) => kind === "" || task.kind === kind)
                .map((task) => (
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
                    <td className="arena-row-actions">
                      <ArenaLink
                        to={`/arena/new?task=${task.id}`}
                        className="btn-secondary"
                        aria-label={`Run ${task.title}`}
                      >
                        Run
                      </ArenaLink>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function howJudged({ has_check, cases, source }: ArenaTaskSummaryDto): string {
  if (!has_check) return "You compare the code and answers.";
  const judge = cases === null ? "A command checks" : `${plural(cases, "hidden test")} check`;
  return `${judge} the result, ${source === "own" ? "with network access" : "offline"}.`;
}

/** What has run of this task, and the way to it. */
function TaskResults({
  task,
  matches: { data, failure },
}: {
  task: ArenaTaskSummaryDto;
  matches: Loaded<ArenaMatchesResponse>;
}) {
  if (data === undefined)
    return failure === undefined ? null : <p>The matches of this task could not be loaded.</p>;
  // The newest first.
  const own = data.matches.filter(({ task_id }) => task_id === task.id);
  const latest = own[0];
  if (latest === undefined) return <p className="arena-quiet">Not run yet.</p>;
  const runs = own
    .filter(({ task_version }) => task_version === task.version)
    .flatMap(({ contenders }) => contenders)
    .reduce((sum, entry) => sum + entry.counted_runs + entry.ungraded_runs, 0);
  return (
    <p className="arena-actions">
      {runs === 0 ? (
        <span className="arena-quiet">No results yet.</span>
      ) : (
        <ArenaLink to={`/arena?show=${task.id}@${task.version}`}>
          Results from {plural(runs, "run")}
        </ArenaLink>
      )}
      <ArenaLink to={`/arena/${latest.id}`}>
        {isActive(latest) ? "Running match" : "Latest match"}
      </ArenaLink>
    </p>
  );
}

export function TaskPage({ matches, updateCatalog, onUnauthorized }: PageProps) {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const load = useCallback(
    (signal: AbortSignal) => fetchArenaTask(id, { signal, onUnauthorized }),
    [id, onUnauthorized],
  );
  const loaded = useLoad(load);
  const back = { to: "/arena/tasks", label: "Tasks" };
  if (loaded.data === undefined) return <Unloaded what="task" back={back} loaded={loaded} />;

  const { task, instructions, files, skipped = 0 } = loaded.data;
  return (
    <section className="arena-stack arena-reading" aria-labelledby="arena-task">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-task" className="page-title">
            {task.title}
          </h1>
          <ArenaLink to={`/arena/new?task=${task.id}`} className="btn-primary">
            New match
          </ArenaLink>
        </div>
        <p className="arena-meta">
          {[
            ...(task.source === "own" ? ["Yours"] : []),
            KINDS[task.kind],
            TIERS[task.tier],
            `up to ${formatDuration(task.time_limit_seconds * 1000)} a run`,
          ].join(" · ")}
        </p>
      </div>
      <p>{howJudged(task)}</p>
      <TaskResults task={task} matches={matches} />

      <section aria-labelledby="arena-task-text">
        <h2 id="arena-task-text" className="arena-section-title">
          Instructions
        </h2>
        <div className="arena-paper">
          <Suspense fallback={<Loading>Loading…</Loading>}>
            <SafeMarkdown showHtml>{instructions}</SafeMarkdown>
          </Suspense>
        </div>
      </section>
      <Fold label={`Starting files (${files.length})`}>
        <ul className="arena-files">
          {files.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      </Fold>
      {skipped === 0 ? null : (
        <p className="arena-note">
          Without {plural(skipped, "link or submodule", "links and submodules")} of the commit,
          which Arena cannot copy.
        </p>
      )}
      {task.source === "own" ? (
        <ConfirmAction
          label="Delete this task"
          question="Delete this task?"
          effect="Its matches and results stay, but it cannot be run again."
          confirm="Yes, delete it"
          keep="Keep it"
          fallback="Unable to delete the task."
          onConfirm={() =>
            deleteArenaTask(task.id, { onUnauthorized }).then(({ tasks }) => {
              updateCatalog({ tasks });
              navigate("/arena/tasks", { replace: true });
            })
          }
        />
      ) : null}
    </section>
  );
}
