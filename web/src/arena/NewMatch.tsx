/**
 * `/arena/new`: the task and setups on one side, what it may cost on the other. The choices live
 * in the address, so they survive a visit to another page. Nothing starts before Start is pressed.
 */
import {
  ARENA_DEFAULT_REPEATS,
  ARENA_MAX_REPEATS,
  ARENA_MAX_SETUPS_PER_MATCH,
  arenaEstimateRequestSchema,
  type ArenaCreateMatchRequest,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
  type ArenaResultsResponse,
  type ArenaSetupEstimateDto,
  type ArenaSetupRef,
  type ArenaTaskSummaryDto,
} from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import {
  arenaRefusal,
  estimateArenaMatch,
  startArenaMatch,
  UnauthorizedError,
  waitArenaMatch,
} from "../api.js";
import { providerLabel } from "../components/session-status.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  DOLLARS_NOTE,
  ErrorText,
  isActive,
  isStopping,
  Loading,
  refusalText,
  useAction,
  useResults,
  type AuthProps,
} from "./common.js";
import {
  describeRecipe,
  formatDollars,
  formatDuration,
  formatPlan,
  formatTokens,
  KINDS,
  listOf,
  plural,
  setupKey,
  setupNames,
  TIERS,
  type Catalog,
} from "./format.js";

export const ESTIMATE_DELAY_MS = 350;
const REPEATS: readonly (readonly [number, string])[] = [
  [1, "A quick look"],
  [3, "A first idea"],
  [5, "A steadier idea"],
  [10, "Enough to start comparing"],
];

/** "opus-high@2" or "opus-high", as a link names a setup. */
function parseSetup(text: string): ArenaSetupRef | undefined {
  const [, recipe_id = "", version] =
    /^([a-z0-9][a-z0-9_-]{0,63})(?:@([1-9]\d{0,5}))?$/.exec(text) ?? [];
  if (recipe_id === "") return undefined;
  return version === undefined ? { recipe_id } : { recipe_id, recipe_version: Number(version) };
}

type Answered<T> = { of: string; data?: T; failure?: unknown };

/** The estimate for `request`, asked when it has stood still for a moment. An older answer is dropped. */
function useEstimate(
  request: ArenaEstimateRequest | undefined,
  onAnswer: (answer: ArenaEstimateResponse) => void,
  onUnauthorized: () => void,
) {
  const of = request === undefined ? "" : JSON.stringify(request);
  const [state, setState] = useState<Answered<ArenaEstimateResponse>>({ of: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (of === "") return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void estimateArenaMatch(arenaEstimateRequestSchema.parse(JSON.parse(of)), {
        signal,
        onUnauthorized,
      }).then(
        (data) => {
          if (signal.aborted) return;
          setState({ of, data });
          onAnswer(data);
        },
        (failure: unknown) => {
          if (!signal.aborted && !(failure instanceof UnauthorizedError)) setState({ of, failure });
        },
      );
    }, ESTIMATE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [of, attempt, onAnswer, onUnauthorized]);
  const isCurrent = state.of === of;
  return {
    /** Kept, but not current, while the next one is on its way. */
    estimate: of === "" ? undefined : state.data,
    isCurrent,
    failure: isCurrent ? state.failure : undefined,
    retry: () => {
      setState({ of: "" });
      setAttempt((count) => count + 1);
    },
    replace: (data: ArenaEstimateResponse) => {
      setState({ of, data });
      onAnswer(data);
    },
  };
}

const readyKey = (taskId: string, setup: string) => `${taskId} ${setup}`;

/**
 * Whether each setup can run a task now: null when it can, else why not, undefined when not known.
 * Every setup is asked about once for each task, but for `skip`, which an estimate tells of.
 */
export function useReadiness(
  recipes: Catalog["recipes"],
  taskId: string,
  skip: readonly string[],
  onUnauthorized: () => void,
) {
  const [known, setKnown] = useState<ReadonlyMap<string, string | null>>(new Map());
  const learn = useCallback(
    ({ task_id, setups }: ArenaEstimateResponse) =>
      setKnown(
        (now) =>
          new Map([
            ...now,
            ...setups.map(
              (setup) => [readyKey(task_id, setupKey(setup)), setup.unavailable_reason] as const,
            ),
          ]),
      ),
    [],
  );
  const missing = (taskId === "" ? [] : (recipes ?? []))
    .map(({ id, version }) => setupKey({ recipe_id: id, recipe_version: version }))
    .filter((key) => !skip.includes(key) && !known.has(readyKey(taskId, key)))
    .join(" ");
  useEffect(() => {
    if (missing === "") return undefined;
    const setups = missing.split(" ").flatMap((key) => parseSetup(key) ?? []);
    const controller = new AbortController();
    const { signal } = controller;
    for (let at = 0; at < setups.length; at += ARENA_MAX_SETUPS_PER_MATCH) {
      const part = setups.slice(at, at + ARENA_MAX_SETUPS_PER_MATCH);
      void estimateArenaMatch(
        { task_id: taskId, repeats: 1, setups: part },
        { signal, onUnauthorized },
      ).then(
        (answer) => {
          if (!signal.aborted) learn(answer);
        },
        // Starting a match asks again, and says why it cannot.
        () => undefined,
      );
    }
    return () => controller.abort();
  }, [taskId, missing, learn, onUnauthorized]);
  return { reasonOf: (setup: string) => known.get(readyKey(taskId, setup)), learn };
}

/** Setups that share an account run one after the other; the longest of these lines is the time. */
export function linesOf(setups: readonly ArenaSetupEstimateDto[]): ArenaSetupEstimateDto[][] {
  const lines: ArenaSetupEstimateDto[][] = [];
  for (const setup of setups) {
    const shares = lines.filter((line) =>
      line.some((other) =>
        other.provider_accounts.some((account) => setup.provider_accounts.includes(account)),
      ),
    );
    for (const line of shares) lines.splice(lines.indexOf(line), 1);
    lines.push([...shares.flat(), setup]);
  }
  return lines;
}

/** The share of each account's 5-hour limit, where every setup on it has earlier readings. */
function planShares(
  estimate: ArenaEstimateResponse,
  results: ArenaResultsResponse | undefined,
): { account: string; percent: number }[] {
  const known = results?.groups.find(
    (group) => group.task_id === estimate.task_id && group.task_version === estimate.task_version,
  )?.setups;
  const accounts = [...new Set(estimate.setups.map((setup) => setup.provider_account))];
  return accounts.flatMap((account) => {
    const shares = estimate.setups
      .filter((setup) => setup.provider_account === account)
      .map(
        (setup) =>
          known?.find((entry) => setupKey(entry) === setupKey(setup))?.limit_5h_percent.median ??
          null,
      );
    return shares.every((share) => share !== null)
      ? [{ account, percent: shares.reduce((sum, share) => sum + share, 0) * estimate.repeats }]
      : [];
  });
}

function Estimate({
  estimate,
  isCurrent,
  results,
}: {
  estimate: ArenaEstimateResponse;
  isCurrent: boolean;
  results: ArenaResultsResponse | undefined;
}) {
  const { setups } = estimate;
  const names = setupNames(setups, null);
  const nameOf = (setup: ArenaSetupEstimateDto) => names.get(setupKey(setup))!;
  const priced = setups.filter((setup) => setup.estimated_cost_usd !== null);
  const atLeast = priced.reduce((sum, setup) => sum + setup.estimated_cost_usd!, 0);
  const lines = linesOf(setups);
  const times = lines.map((line) =>
    line.every((setup) => setup.estimated_duration_ms !== null)
      ? line.reduce((sum, setup) => sum + setup.estimated_duration_ms!, 0)
      : null,
  );
  const time = times.some((entry) => entry === null)
    ? null
    : Math.max(...times.map((entry) => entry!));
  const shared = lines.filter((line) => line.length > 1);
  const shares = planShares(estimate, results);
  return (
    <div aria-busy={!isCurrent} className="arena-estimate-body">
      <p className="arena-estimate-cost">
        {estimate.total_cost_usd !== null
          ? `About ${formatDollars(estimate.total_cost_usd)}`
          : priced.length > 0
            ? `At least ${formatDollars(atLeast)}`
            : "Cost not known yet"}
      </p>
      {estimate.total_cost_usd === null ? (
        <p className="arena-note">
          Holt goes by earlier runs of the same setup on this task. With 1 run each you find out
          cheaply.
        </p>
      ) : null}
      <dl className="arena-facts">
        <div>
          <dt>Time</dt>
          <dd>{time === null ? "Not known yet" : `About ${formatDuration(time)}`}</dd>
        </div>
        {estimate.total_tokens === null ? null : (
          <div>
            <dt>Tokens</dt>
            <dd>About {formatTokens(estimate.total_tokens)}</dd>
          </div>
        )}
        {shares.map(({ account, percent }) => (
          <div key={account}>
            <dt>{providerLabel(account)} 5-hour limit</dt>
            <dd>About {formatPlan(percent)}</dd>
          </div>
        ))}
      </dl>
      <h3>For each setup</h3>
      <dl className="arena-facts">
        {setups.map((setup) => (
          <div key={setupKey(setup)}>
            <dt>{nameOf(setup)}</dt>
            <dd>
              {setup.estimated_cost_usd === null
                ? setup.sample_count === 0
                  ? "Never run"
                  : "No price"
                : formatDollars(setup.estimated_cost_usd)}
            </dd>
          </div>
        ))}
      </dl>
      {shared.map((line) => (
        <p key={line.map(setupKey).join()} className="arena-note">
          {listOf(line.map(nameOf))} use the same account, so they take turns.
        </p>
      ))}
    </div>
  );
}

function TaskChoice({
  tasks,
  picked,
  onPick,
}: {
  tasks: readonly ArenaTaskSummaryDto[];
  picked: string;
  onPick: (id: string) => void;
}) {
  return (
    <fieldset>
      <legend>Task</legend>
      <div className="arena-choices">
        {tasks.map((task) => (
          <label key={task.id} className="arena-option">
            <input
              type="radio"
              name="arena-task"
              checked={task.id === picked}
              onChange={() => onPick(task.id)}
            />
            <span>
              <strong>{task.title}</strong>
              {task.summary === "" ? null : <span className="arena-note">{task.summary}</span>}
            </span>
            <span className="arena-option-side">
              {TIERS[task.tier]}
              <span className="arena-note">{KINDS[task.kind]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function NewMatch({ catalog, matches, onUnauthorized }: PageProps) {
  const navigate = useNavigate();
  const { key: visit, state } = useLocation();
  const how = useNavigationType();
  const [params, setParams] = useSearchParams();
  // The choices, as the address has them. The router takes over a new address later than a click,
  // so a change starts from here: from the address, the second of two quick ones would undo the first.
  const [choices, setChoices] = useState(() => params.toString());
  const [seen, setSeen] = useState(visit);
  if (seen !== visit) {
    setSeen(visit);
    // Another visit to this page, and not the address written below.
    if (how !== "REPLACE") setChoices(params.toString());
  }
  useEffect(() => {
    if (choices !== params.toString()) setParams(choices, { replace: true, state });
  }, [choices, params, setParams, state]);
  const tasks = [...(catalog.tasks ?? [])].sort(
    (a, b) => Object.keys(TIERS).indexOf(a.tier) - Object.keys(TIERS).indexOf(b.tier),
  );
  const recipes = catalog.recipes ?? [];
  const latest = recipes.map(({ id, version, name }) => ({
    recipe_id: id,
    recipe_version: version,
    recipe_name: name,
  }));
  /** What an address chooses, without what Holt does not know. */
  const read = (text: string) => {
    const from = new URLSearchParams(text);
    const asked = Number(from.get("repeats") ?? ARENA_DEFAULT_REPEATS);
    return {
      taskId: tasks.find(({ id }) => id === from.get("task"))?.id ?? tasks[0]?.id ?? "",
      repeats:
        Number.isInteger(asked) && asked >= 1 && asked <= ARENA_MAX_REPEATS
          ? asked
          : ARENA_DEFAULT_REPEATS,
      chosen: new Map(
        from.getAll("setup").flatMap((part) => {
          const setup = parseSetup(part);
          const now = latest.find(({ recipe_id }) => recipe_id === setup?.recipe_id);
          if (setup === undefined || now === undefined) return [];
          const entry = { ...now, recipe_version: setup.recipe_version ?? now.recipe_version };
          return [[setupKey(entry), entry] as const];
        }),
      ),
    };
  };
  const { taskId, repeats, chosen } = read(choices);
  const task = tasks.find(({ id }) => id === taskId);
  // A link to a match keeps the versions it ran, which may not be the latest.
  const rows = latest.flatMap((now) => [
    now,
    ...[...chosen.values()].filter(
      (entry) => entry.recipe_id === now.recipe_id && entry.recipe_version !== now.recipe_version,
    ),
  ]);
  const names = setupNames(rows, recipes);

  const choose = (next: { task?: string; repeats?: number; add?: string; remove?: string }) =>
    setChoices((text) => {
      const now = read(text);
      const setups = [...now.chosen.keys()].filter((key) => key !== next.remove);
      return new URLSearchParams([
        ["task", next.task ?? now.taskId],
        ...[...setups, ...(next.add === undefined ? [] : [next.add])].map((key) => ["setup", key]),
        ["repeats", String(next.repeats ?? now.repeats)],
      ]).toString();
    });

  const { reasonOf, learn } = useReadiness(
    catalog.recipes,
    taskId,
    [...chosen.keys()],
    onUnauthorized,
  );
  const { data: results } = useResults(onUnauthorized);
  const isTooMany = chosen.size > ARENA_MAX_SETUPS_PER_MATCH;
  const request: ArenaEstimateRequest | undefined =
    taskId === "" || chosen.size === 0 || isTooMany
      ? undefined
      : {
          task_id: taskId,
          setups: [...chosen.values()].map(({ recipe_id, recipe_version }) => ({
            recipe_id,
            recipe_version,
          })),
          repeats,
        };
  const { estimate, isCurrent, failure, retry, replace } = useEstimate(
    request,
    learn,
    onUnauthorized,
  );
  const { busy, error, setError, run } = useAction();
  const running = matches.data?.matches.find(isActive);
  const blocked = isCurrent
    ? (estimate?.setups.filter((setup) => setup.unavailable_reason !== null) ?? [])
    : [];
  const canStart =
    request !== undefined && estimate !== undefined && isCurrent && blocked.length === 0 && !busy;

  /** Sends the match the owner has seen the estimate of, and opens the page it shows on. */
  const confirm = (
    send: (request: ArenaCreateMatchRequest, options: AuthProps) => Promise<string>,
  ) => {
    if (!canStart) return;
    run(
      () =>
        send({ ...request, estimate_hash: estimate.estimate_hash }, { onUnauthorized }).then(
          (path) => {
            matches.reload();
            navigate(path);
          },
          (reason: unknown) => {
            const refusal = arenaRefusal(reason);
            if (refusal?.error !== "estimate_changed" || refusal.estimate === undefined)
              throw reason;
            replace(refusal.estimate);
            setError("The estimate has changed since you looked. Check it, then start again.");
          },
        ),
      "Unable to start the match.",
    );
  };

  const count = chosen.size * repeats;
  return (
    <section aria-labelledby="arena-new">
      <BackLink to="/arena" label="Results" />
      <h1 id="arena-new" className="page-title">
        New match
      </h1>
      {catalog.tasks === null || catalog.recipes === null ? (
        <p>The tasks or setups could not be loaded. Reload the page to try again.</p>
      ) : (
        <div className="arena-split arena-split--form">
          <form className="arena-form" onSubmit={(event) => event.preventDefault()}>
            {tasks.length === 0 ? (
              <p>
                There are no tasks yet.{" "}
                <ArenaLink to="/arena/tasks/new">Make one from your own work</ArenaLink>
              </p>
            ) : (
              <TaskChoice tasks={tasks} picked={taskId} onPick={(id) => choose({ task: id })} />
            )}
            <fieldset>
              <legend>Setups</legend>
              {rows.length === 0 ? null : (
                <div className="arena-choices">
                  {rows.map((entry) => {
                    const key = setupKey(entry);
                    const recipe = recipes.find(
                      ({ id, version }) =>
                        id === entry.recipe_id && version === entry.recipe_version,
                    );
                    const reason = reasonOf(key);
                    return (
                      <label key={key} className="arena-option">
                        <input
                          type="checkbox"
                          checked={chosen.has(key)}
                          onChange={(event) =>
                            choose(event.target.checked ? { add: key } : { remove: key })
                          }
                        />
                        <span>
                          <strong>{names.get(key)}</strong>
                          <span className="arena-note">
                            {recipe === undefined
                              ? `Version ${entry.recipe_version}, before the setup was changed`
                              : describeRecipe(recipe, catalog.providers).join(" · ")}
                          </span>
                        </span>
                        {reason === undefined ? null : (
                          <span className="arena-ready" data-ready={reason === null}>
                            {reason === null ? "Ready" : "Cannot run now"}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
              <ArenaLink to="/arena/setups/new" className="btn-secondary">
                Add a setup
              </ArenaLink>
            </fieldset>
            <fieldset>
              <legend>Runs for each setup</legend>
              <div className="arena-repeats">
                {[
                  ...REPEATS,
                  ...(REPEATS.some(([option]) => option === repeats)
                    ? []
                    : [[repeats, "From the link"] as const]),
                ].map(([option, meaning]) => (
                  <label key={option} className="arena-option">
                    <input
                      type="radio"
                      name="arena-repeats"
                      checked={option === repeats}
                      onChange={() => choose({ repeats: option })}
                    />
                    <span>
                      <strong>{option}</strong>
                      <span className="arena-note">{meaning}</span>
                    </span>
                  </label>
                ))}
              </div>
              <p className="arena-note">
                The same setup does better on one run and worse on the next. Runs add up over
                matches, so you can start small.
              </p>
            </fieldset>
          </form>

          <aside className="arena-estimate" aria-labelledby="arena-estimate">
            <h2 id="arena-estimate">Before you start</h2>
            {isTooMany ? (
              <p>Choose at most {ARENA_MAX_SETUPS_PER_MATCH} setups for one match.</p>
            ) : request === undefined ? (
              <p>Choose the setups to compare, and Holt shows what the match may cost.</p>
            ) : failure !== undefined ? (
              <>
                <ErrorText>{refusalText(failure, "Unable to work out the cost.")}</ErrorText>
                <button type="button" className="btn-secondary" onClick={retry}>
                  Try again
                </button>
              </>
            ) : estimate === undefined ? (
              <Loading>Working out the cost…</Loading>
            ) : (
              <Estimate estimate={estimate} isCurrent={isCurrent} results={results} />
            )}
            {blocked.map((setup) => (
              <div key={setupKey(setup)} className="arena-notice">
                <p>
                  <strong>{setup.recipe_name} cannot run now.</strong> {setup.unavailable_reason}
                </p>
                <ArenaLink to={`/arena/setups/${setup.recipe_id}`}>Open the setup</ArenaLink>
              </div>
            ))}
            {running === undefined ? null : (
              <div className="arena-notice">
                <p>
                  Another match is {isStopping(running) ? "stopping" : "running"}. This one can
                  start when it has ended.
                </p>
                <ArenaLink to={`/arena/${running.id}`}>Watch it</ArenaLink>
              </div>
            )}
            <ErrorText>{error}</ErrorText>
            <div className="arena-estimate-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={!canStart || running !== undefined}
                onClick={() =>
                  confirm((match, options) =>
                    startArenaMatch(match, options).then((answer) => `/arena/${answer.match.id}`),
                  )
                }
              >
                {count === 0 ? "Start" : `Start ${plural(count, "run")}`}
              </button>
              {matches.data?.leftover === true ? (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={!canStart}
                  onClick={() =>
                    confirm((match, options) => waitArenaMatch(match, options).then(() => "/arena"))
                  }
                >
                  Start when quota is left over
                </button>
              ) : null}
            </div>
            <p className="arena-note">
              {task === undefined
                ? ""
                : `A run is stopped after ${formatDuration(task.time_limit_seconds * 1000)}. `}
              {DOLLARS_NOTE}
            </p>
          </aside>
        </div>
      )}
    </section>
  );
}
