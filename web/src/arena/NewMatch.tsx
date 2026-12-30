/** `/arena/new`: choose, see what it may cost, then confirm. Nothing runs before the last step. */
import {
  ARENA_DEFAULT_REPEATS,
  ARENA_MAX_REPEATS,
  ARENA_MAX_SETUPS_PER_MATCH,
  type ArenaCreateMatchRequest,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
} from "@holt/shared";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  arenaRefusal,
  estimateArenaMatch,
  fetchArenaMatches,
  startArenaMatch,
  waitArenaMatch,
  UnauthorizedError,
} from "../api.js";
import { refusalText, useLoad, type AuthProps } from "./common.js";
import {
  describeRecipe,
  formatDollars,
  formatDuration,
  formatTokens,
  listOf,
  plural,
  setupKey,
  setupNames,
  unavailableText,
  type Catalog,
} from "./format.js";

const TIERS = { S: "Small", M: "Medium" } as const;

function Confirm({
  estimate,
  taskTitle,
  timeLimit,
  runningId,
  busy,
  error,
  onStart,
  onWait,
  onChange,
}: {
  estimate: ArenaEstimateResponse;
  taskTitle: string;
  timeLimit: number;
  runningId: string | undefined;
  busy: boolean;
  error: string;
  onStart: () => void;
  /** Absent while the owner has not let Holt use quota that is left over. */
  onWait: (() => void) | undefined;
  onChange: () => void;
}) {
  const heading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => heading.current?.focus(), []);
  const names = setupNames(estimate.setups, null);
  const blocked = estimate.setups.filter((setup) => setup.unavailable_reason !== null);
  const reasons = [...new Set(blocked.map((setup) => unavailableText(setup.unavailable_reason!)))];
  if (blocked.length > 0) {
    return (
      <section className="card arena-confirm" aria-labelledby="arena-confirm">
        <h2 id="arena-confirm" ref={heading} tabIndex={-1} className="arena-verdict">
          This match cannot start
        </h2>
        {blocked.length < estimate.setups.length ? (
          <p>
            {listOf(blocked.map((setup) => names.get(setupKey(setup))!))} cannot run on this Holt.
          </p>
        ) : null}
        {reasons.map((reason) => (
          <p key={reason}>{reason}</p>
        ))}
        <div className="arena-actions">
          <button type="button" className="btn-secondary" onClick={onChange}>
            Change the match
          </button>
        </div>
      </section>
    );
  }
  const priced = estimate.setups.filter((setup) => setup.estimated_cost_usd !== null);
  const atLeast = priced.reduce((sum, setup) => sum + setup.estimated_cost_usd!, 0);
  const accounts = [...new Set(estimate.setups.flatMap((setup) => setup.provider_accounts))];
  return (
    <section className="card arena-confirm" aria-labelledby="arena-confirm">
      <h2 id="arena-confirm" ref={heading} tabIndex={-1} className="arena-verdict">
        {estimate.total_cost_usd !== null
          ? `About ${formatDollars(estimate.total_cost_usd)}`
          : priced.length > 0
            ? `At least ${formatDollars(atLeast)}`
            : "Cost unknown"}
      </h2>
      <p>
        {plural(estimate.total_runs, "run")} of “{taskTitle}”: {plural(estimate.repeats, "run")} for
        each of {estimate.setups.length} setups.
        {estimate.total_tokens === null
          ? ""
          : ` About ${formatTokens(estimate.total_tokens)} tokens.`}
      </p>
      {estimate.total_cost_usd === null ? (
        <p>
          Holt goes by earlier runs of the same setup on this task, and not every setup here has one
          with a known price. To find out cheaply, start with 1 run of each.
        </p>
      ) : null}
      <ul className="arena-costs">
        {estimate.setups.map((setup) => (
          <li key={setupKey(setup)}>
            <span>
              <strong>{names.get(setupKey(setup))}</strong>
              <span className="arena-note">
                {setup.sample_count === 0
                  ? "No earlier runs to go by"
                  : `From ${plural(setup.sample_count, "earlier run")}`}
              </span>
            </span>
            <span className="arena-cost">
              <strong>
                {setup.estimated_cost_usd === null
                  ? "Unknown"
                  : formatDollars(setup.estimated_cost_usd)}
              </strong>
              {setup.estimated_duration_ms === null ? null : (
                <span className="arena-note">
                  about {formatDuration(setup.estimated_duration_ms)}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      <p className="arena-note">
        This spends from your plan on the {listOf(accounts)}{" "}
        {accounts.length === 1 ? "account" : "accounts"}. Dollars are what the same tokens would
        cost through the API, not your bill. Each run is stopped after{" "}
        {formatDuration(timeLimit * 1000)}. Setups that share an account take turns.
      </p>
      {runningId !== undefined ? (
        <div className="feed-notice" role="status">
          <p>
            Another match is running. This one can start when it ends.{" "}
            <Link to={`/arena/${runningId}`}>Watch it</Link>
          </p>
        </div>
      ) : null}
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {onWait === undefined ? null : (
        <p className="arena-note">
          Left over means: a limit resets soon, and by earlier runs this match fits and ends before
          that.
        </p>
      )}
      <div className="arena-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy || runningId !== undefined}
          onClick={onStart}
        >
          {busy ? "Starting…" : `Start ${plural(estimate.total_runs, "run")}`}
        </button>
        {onWait === undefined ? null : (
          <button type="button" className="btn-secondary" disabled={busy} onClick={onWait}>
            Start when quota is left over
          </button>
        )}
        <button type="button" className="btn-secondary" disabled={busy} onClick={onChange}>
          Change
        </button>
      </div>
    </section>
  );
}

const runningMatch = ({ matches }: Awaited<ReturnType<typeof fetchArenaMatches>>) =>
  matches.some((match) => match.status === "running");

export function NewMatch({ catalog, onUnauthorized }: AuthProps & { catalog: Catalog }) {
  const id = useId();
  const navigate = useNavigate();
  // What to start from: "Run it again", or back from adding a setup.
  const [params] = useSearchParams();
  const tasks = catalog.tasks ?? [];
  const recipes = catalog.recipes ?? [];
  const [taskId, setTaskId] = useState(() => {
    const asked = params.get("task");
    return tasks.some((task) => task.id === asked) ? asked! : (tasks[0]?.id ?? "");
  });
  const [chosen, setChosen] = useState<readonly string[]>(() => params.getAll("setup"));
  const [repeats, setRepeats] = useState(
    () => params.get("repeats") ?? String(ARENA_DEFAULT_REPEATS),
  );
  const [estimate, setEstimate] = useState<ArenaEstimateResponse>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checked, setChecked] = useState(false);
  const loadMatches = useCallback(
    (signal: AbortSignal) => fetchArenaMatches({ signal, onUnauthorized }),
    [onUnauthorized],
  );
  const overview = useLoad(loadMatches, runningMatch).data;
  const runningId = overview?.matches.find((match) => match.status === "running")?.id;

  const task = tasks.find((entry) => entry.id === taskId);
  const setups = recipes.filter((recipe) => chosen.includes(recipe.id));
  const names = setupNames(
    recipes.map((recipe) => ({
      recipe_id: recipe.id,
      recipe_version: recipe.version,
      recipe_name: recipe.name,
    })),
    recipes,
  );
  const count = Number(repeats);
  const problem =
    setups.length < 2
      ? "Choose at least two setups."
      : setups.length > ARENA_MAX_SETUPS_PER_MATCH
        ? `Choose at most ${ARENA_MAX_SETUPS_PER_MATCH} setups.`
        : !Number.isInteger(count) || count < 1 || count > ARENA_MAX_REPEATS
          ? `Runs for each setup must be a whole number from 1 to ${ARENA_MAX_REPEATS}.`
          : "";
  const request: ArenaEstimateRequest = {
    task_id: taskId,
    setups: setups.map((recipe) => ({ recipe_id: recipe.id, recipe_version: recipe.version })),
    repeats: count,
  };
  const choices = new URLSearchParams([
    ["task", taskId],
    ...chosen.map((setup) => ["setup", setup]),
    ["repeats", repeats],
  ]).toString();

  const failed = (failure: unknown, fallback: string) => {
    if (failure instanceof UnauthorizedError) return;
    setBusy(false);
    setError(refusalText(failure, fallback));
  };

  const askEstimate = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (problem !== "" || busy) return;
    setBusy(true);
    setError("");
    void estimateArenaMatch(request, { onUnauthorized }).then(
      (answer) => {
        setBusy(false);
        setEstimate(answer);
      },
      (failure: unknown) => failed(failure, "Unable to work out the cost."),
    );
  };

  /** Starts the confirmed match, now or when quota is left over. Resolves to where it shows. */
  const confirm = (
    send: (request: ArenaCreateMatchRequest, options: AuthProps) => Promise<string>,
  ) => {
    if (estimate === undefined || busy) return;
    setBusy(true);
    setError("");
    void send({ ...request, estimate_hash: estimate.estimate_hash }, { onUnauthorized }).then(
      (path) => navigate(path),
      (failure: unknown) => {
        const refusal = arenaRefusal(failure);
        if (refusal?.error === "estimate_changed" && refusal.estimate !== undefined) {
          setBusy(false);
          setEstimate(refusal.estimate);
          setError("The cost has changed since you looked. Check it, then start again.");
          return;
        }
        failed(failure, "Unable to start the match.");
      },
    );
  };

  return (
    <section aria-labelledby="arena-new">
      <p>
        <Link to="/arena" className="arena-back">
          All matches
        </Link>
      </p>
      <h1 id="arena-new" className="page-title">
        New match
      </h1>
      {tasks.length === 0 ? (
        <div className="card">
          <p>
            {catalog.tasks === null
              ? "The list of tasks could not be loaded. Reload the page to try again."
              : "No Arena tasks are installed on this Holt."}
          </p>
        </div>
      ) : catalog.recipes === null ? (
        <div className="card">
          <p>The list of setups could not be loaded. Reload the page to try again.</p>
        </div>
      ) : recipes.length < 2 ? (
        <div className="card arena-empty">
          <h2>{recipes.length === 0 ? "First, add two setups" : "Add one more setup"}</h2>
          <p>
            A setup is a model with its effort level and, if you like, extra instructions. A match
            compares two or more.
            {recipes[0] === undefined ? "" : ` You have one: ${recipes[0].name}.`}
          </p>
          <Link to={`/arena/setups/new?${choices}`} className="btn-link">
            Add a setup
          </Link>
        </div>
      ) : estimate !== undefined ? (
        <Confirm
          estimate={estimate}
          taskTitle={task?.title ?? taskId}
          timeLimit={task?.time_limit_seconds ?? 0}
          runningId={runningId}
          busy={busy}
          error={error}
          onStart={() =>
            confirm((match, options) =>
              startArenaMatch(match, options).then((answer) => `/arena/${answer.match.id}`),
            )
          }
          onWait={
            overview?.leftover === true
              ? () =>
                  confirm((match, options) => waitArenaMatch(match, options).then(() => "/arena"))
              : undefined
          }
          onChange={() => {
            setEstimate(undefined);
            setError("");
          }}
        />
      ) : (
        <form className="card arena-form" onSubmit={askEstimate} noValidate>
          <label className="arena-field">
            Task
            <select
              value={taskId}
              onChange={(event) => setTaskId(event.target.value)}
              aria-describedby={`${id}-task`}
            >
              {tasks.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.title}
                </option>
              ))}
            </select>
          </label>
          {task === undefined ? null : (
            <p id={`${id}-task`} className="arena-note">
              {TIERS[task.tier]} coding task. A run may take up to{" "}
              {formatDuration(task.time_limit_seconds * 1000)}.
            </p>
          )}

          <fieldset className="arena-choices">
            <legend>Setups to compare</legend>
            <div className="row-list">
              {recipes.map((recipe) => {
                const details = describeRecipe(recipe, catalog.providers);
                return (
                  <label key={recipe.id} className="arena-choice">
                    <input
                      type="checkbox"
                      checked={chosen.includes(recipe.id)}
                      onChange={(event) => {
                        const on = event.target.checked;
                        setChosen((last) =>
                          on ? [...last, recipe.id] : last.filter((entry) => entry !== recipe.id),
                        );
                      }}
                    />
                    <span>
                      <strong>
                        {names.get(
                          setupKey({ recipe_id: recipe.id, recipe_version: recipe.version }),
                        )}
                      </strong>
                      {details && <span className="arena-note">{details}</span>}
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="arena-actions">
              <Link to={`/arena/setups/new?${choices}`} className="arena-add">
                Add a setup
              </Link>
              <Link to="/arena/setups" className="arena-add">
                Manage setups
              </Link>
            </div>
          </fieldset>

          <label className="arena-field arena-field--short">
            Runs for each setup
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={ARENA_MAX_REPEATS}
              value={repeats}
              onChange={(event) => setRepeats(event.target.value)}
              aria-describedby={`${id}-repeats`}
            />
          </label>
          <p id={`${id}-repeats`} className="arena-note">
            Runs add up over matches. A winner can be named after 30 runs of each setup.
          </p>

          {(checked && problem !== "") || error !== "" ? (
            <p className="error-text" role="alert">
              {error === "" ? problem : error}
            </p>
          ) : null}
          <div className="arena-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "Working it out…" : "See the cost"}
            </button>
            <span className="arena-note">Nothing starts yet.</span>
          </div>
        </form>
      )}
    </section>
  );
}
