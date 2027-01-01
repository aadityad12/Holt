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
  type ArenaRecipeDto,
  type ArenaSetupEstimateDto,
  type ArenaTaskSummaryDto,
} from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { UnauthorizedError } from "../api.js";
import { arenaRefusal, estimateArenaMatch, startArenaMatch, waitArenaMatch } from "../api/arena.js";
import { providerLabel } from "../components/session-status.js";
import type { PageProps } from "./ArenaPage.js";
import {
  ArenaLink,
  BackLink,
  DOLLARS_NOTE,
  ErrorText,
  Fold,
  isActive,
  isStopping,
  Loading,
  refusalText,
  useAction,
  useRecipeVersions,
  type AuthProps,
} from "./common.js";
import { differenceOf } from "./difference.js";
import { FirstSteps } from "./FirstSteps.js";
import {
  describeRecipe,
  formatDollars,
  formatDuration,
  formatPlan,
  formatTokens,
  inOrder,
  KINDS,
  listOf,
  parseSetup,
  plural,
  setupKey,
  setupNames,
  TIERS,
  withSetup,
} from "./format.js";
import { AddModel, VariationForm, WithoutButtons } from "./Variation.js";

export const ESTIMATE_DELAY_MS = 350;
const REPEATS = [1, 3, 5, 10];

type Answered<T> = { of: string; data?: T; failure?: unknown };

/** The estimate for `request`, asked when it has stood still for a moment. An older answer is dropped. */
function useEstimate(request: ArenaEstimateRequest | undefined, onUnauthorized: () => void) {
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
          if (!signal.aborted) setState({ of, data });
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
  }, [of, attempt, onUnauthorized]);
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
    replace: (data: ArenaEstimateResponse) => setState({ of, data }),
  };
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
function planShares({ setups, repeats }: ArenaEstimateResponse) {
  const accounts = [...new Set(setups.map((setup) => setup.provider_account))];
  return accounts.flatMap((account) => {
    const shares = setups
      .filter((setup) => setup.provider_account === account)
      .map((setup) => setup.limit_5h_percent_per_run);
    return shares.every((share) => share !== null)
      ? [{ account, percent: shares.reduce((sum, share) => sum + share, 0) * repeats }]
      : [];
  });
}

function Estimate({
  estimate,
  isCurrent,
  limit,
}: {
  estimate: ArenaEstimateResponse;
  isCurrent: boolean;
  /** The most that a run may take. */
  limit: string;
}) {
  const { setups } = estimate;
  if (setups.every((setup) => setup.sample_count === 0))
    return (
      <p aria-busy={!isCurrent}>First run of this task: cost not known. Up to {limit} each.</p>
    );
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
  const shares = planShares(estimate);
  const unpriced = setups.filter((setup) => setup.estimated_cost_usd === null);
  return (
    <div aria-busy={!isCurrent} className="arena-estimate-body">
      <p className="arena-estimate-cost">
        {estimate.total_cost_usd !== null
          ? `About ${formatDollars(estimate.total_cost_usd)}`
          : priced.length > 0
            ? `At least ${formatDollars(atLeast)}`
            : "Cost not known yet"}
      </p>
      {priced.length > 0 && priced.every((setup) => setup.cost_sample_count === 1) ? (
        <p className="arena-note">From 1 earlier run{priced.length === 1 ? "" : " each"}.</p>
      ) : null}
      {unpriced.length === 0 ? null : (
        <p className="arena-note">
          No earlier cost of this task for {listOf(unpriced.map(nameOf))}.
        </p>
      )}
      <dl className="arena-facts">
        <div>
          <dt>Time</dt>
          <dd>{time === null ? "Not known yet" : `About ${formatDuration(time)}`}</dd>
        </div>
        {shares.map(({ account, percent }) => (
          <div key={account}>
            <dt>{providerLabel(account)} 5-hour limit</dt>
            <dd>About {formatPlan(percent)}</dd>
          </div>
        ))}
      </dl>
      {lines.some((line) => line.length > 1) ? (
        <p className="arena-note">Shared account · runs take turns</p>
      ) : null}
      <Fold label="Estimate details">
        <div>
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
            {estimate.total_tokens === null ? null : (
              <div>
                <dt>Tokens</dt>
                <dd>About {formatTokens(estimate.total_tokens)}</dd>
              </div>
            )}
          </dl>
          <p className="arena-note">Worked out from earlier runs of this task. {DOLLARS_NOTE}</p>
        </div>
      </Fold>
    </div>
  );
}

function TaskPicker({
  tasks,
  picked,
  onPick,
}: {
  tasks: readonly ArenaTaskSummaryDto[];
  picked: ArenaTaskSummaryDto | undefined;
  onPick: (id: string) => void;
}) {
  const groups = (["own", "starter"] as const)
    .map((source) => tasks.filter((task) => task.source === source))
    .filter((group) => group.length > 0);
  return (
    <fieldset>
      <legend>Task</legend>
      <div className="arena-picker arena-field">
        <select
          aria-label="Task"
          value={picked?.id ?? ""}
          onChange={(event) => onPick(event.target.value)}
        >
          {picked === undefined ? (
            <option value="" disabled>
              Choose a task
            </option>
          ) : null}
          {groups.map((group) => (
            <optgroup
              key={group[0]!.source}
              label={group[0]!.source === "own" ? "Your tasks" : "Starter tasks"}
            >
              {group.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.title} · {TIERS[task.tier]} · {KINDS[task.kind]}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <ArenaLink to="/arena/tasks/new" className="btn-secondary">
          New task
        </ArenaLink>
      </div>
      {picked === undefined ? (
        <p className="arena-notice">This task is no longer available. Choose another.</p>
      ) : (
        <p className="arena-note">
          {picked.summary} A run may take up to {formatDuration(picked.time_limit_seconds * 1000)}.
        </p>
      )}
    </fieldset>
  );
}

export function NewMatch({ catalog, matches, updateCatalog, onUnauthorized }: PageProps) {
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
  const tasks = inOrder(catalog.tasks ?? []);
  const recipes = catalog.recipes ?? [];
  const latest = recipes.map(({ id, version, name }) => ({
    recipe_id: id,
    recipe_version: version,
    recipe_name: name,
  }));
  /** What an address chooses. `gone` are the setups in it that Holt does not know. */
  const read = (text: string) => {
    const from = new URLSearchParams(text);
    const asked = Number(from.get("repeats") ?? ARENA_DEFAULT_REPEATS);
    const chosen = new Map<
      string,
      { recipe_id: string; recipe_version: number; recipe_name?: string }
    >();
    const gone: string[] = [];
    for (const part of from.getAll("setup")) {
      const setup = parseSetup(part);
      const now = latest.find(({ recipe_id }) => recipe_id === setup?.recipe_id);
      if (setup === undefined || now === undefined) gone.push(part);
      else {
        const version = setup.recipe_version ?? now.recipe_version;
        // Only borrow the latest name when the version itself is the latest.
        const entry =
          version === now.recipe_version
            ? now
            : { recipe_id: now.recipe_id, recipe_version: version };
        chosen.set(setupKey(entry), entry);
      }
    }
    return {
      taskId: from.get("task") ?? tasks[0]?.id ?? "",
      repeats:
        Number.isInteger(asked) && asked >= 1 && asked <= ARENA_MAX_REPEATS
          ? asked
          : ARENA_DEFAULT_REPEATS,
      chosen,
      gone,
      /** The setup that a variation is being made of. */
      vary: from.get("vary") ?? "",
    };
  };
  const { taskId, repeats, chosen, gone: unknownInUrl, vary } = read(choices);
  const {
    versions,
    loading: versionsLoading,
    isMissing,
  } = useRecipeVersions([...chosen.values()], recipes, onUnauthorized);
  const gone = [
    ...unknownInUrl,
    ...[...chosen.values()].filter(isMissing).map((entry) => setupKey(entry)),
  ];
  const task = tasks.find(({ id }) => id === taskId);
  // A link to a match keeps the versions it ran, which may not be the latest.
  const rows = latest.flatMap((now) => [
    now,
    ...[...chosen.values()]
      .filter(
        (entry) =>
          entry.recipe_id === now.recipe_id &&
          entry.recipe_version !== now.recipe_version &&
          !isMissing(entry),
      )
      .map((entry) => {
        const historical = versions.get(setupKey(entry));
        return historical === undefined ? entry : { ...entry, recipe_name: historical.name };
      }),
  ]);
  const names = setupNames(rows, [...versions.values()]);
  const recipeOf = (entry: { recipe_id: string; recipe_version: number }) =>
    versions.get(setupKey(entry));

  const choose = (next: {
    task?: string;
    repeats?: number;
    add?: string;
    remove?: string;
    vary?: string;
  }) =>
    setChoices((text) => {
      const now = read(text);
      const setups = [...now.chosen.entries()]
        .filter(
          ([key, entry]) => key !== next.remove && !(next.add !== undefined && isMissing(entry)),
        )
        .map(([key]) => key);
      if (next.add !== undefined && !setups.includes(next.add)) setups.push(next.add);
      const open = next.vary ?? now.vary;
      return new URLSearchParams([
        ["task", next.task ?? now.taskId],
        // Another setup takes the place of one that is gone.
        ...[...setups, ...(next.add === undefined ? now.gone : [])].map((key) => ["setup", key]),
        ["repeats", String(next.repeats ?? now.repeats)],
        ...(setups.includes(open) ? [["vary", open]] : []),
      ]).toString();
    });
  const [isAdding, setIsAdding] = useState(recipes.length === 0);
  /** The setup just made, whose box takes the focus. */
  const added = useRef("");
  const addSetup = (recipe: ArenaRecipeDto) => {
    updateCatalog({ recipes: withSetup(recipes, recipe) });
    added.current = `${recipe.id}@${recipe.version}`;
    choose({ add: added.current });
  };

  const isTooMany = chosen.size > ARENA_MAX_SETUPS_PER_MATCH;
  const request: ArenaEstimateRequest | undefined =
    task === undefined || chosen.size === 0 || gone.length > 0 || isTooMany || versionsLoading
      ? undefined
      : {
          task_id: task.id,
          setups: [...chosen.values()].map(({ recipe_id, recipe_version }) => ({
            recipe_id,
            recipe_version,
          })),
          repeats,
        };
  const { estimate, isCurrent, failure, retry, replace } = useEstimate(request, onUnauthorized);
  const { busy, error, setError, run } = useAction();
  const running = matches.data?.matches.find(isActive);
  const blocked = isCurrent
    ? (estimate?.setups.filter((setup) => setup.unavailable_reason !== null) ?? [])
    : [];
  const varied = chosen.get(vary);
  const isVarying = varied !== undefined && (recipeOf(varied) !== undefined || versionsLoading);
  const canStart =
    request !== undefined &&
    estimate !== undefined &&
    isCurrent &&
    blocked.length === 0 &&
    !isVarying &&
    !versionsLoading &&
    !busy;

  /** Sends the match the owner has seen the estimate of, and opens the page it shows on. */
  const confirm = (
    send: (request: ArenaCreateMatchRequest, options: AuthProps) => Promise<string>,
  ) => {
    if (!canStart) return;
    run(
      () =>
        send({ ...request, estimate_hash: estimate.estimate_hash }, { onUnauthorized }).then(
          (path) => navigate(path),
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
  const [one, two] = [...chosen.values()].map(recipeOf);
  const difference = chosen.size === 2 && one && two ? differenceOf(one, two) : null;
  return (
    <section className="arena-stack" aria-labelledby="arena-new">
      <div>
        <BackLink to="/arena" label="Results" />
        <h1 id="arena-new" className="page-title">
          New match
        </h1>
      </div>
      {tasks.length === 0 || catalog.recipes === null ? (
        <FirstSteps catalog={catalog} />
      ) : (
        <>
          {running === undefined ? null : (
            <div className="arena-notice arena-notice-row" id="arena-running">
              <p>
                Another match is {isStopping(running) ? "stopping" : "running"}. You can start this
                one when it finishes.
              </p>
              <ArenaLink to={`/arena/${running.id}`}>Watch it</ArenaLink>
            </div>
          )}
          <div className="arena-split">
            <div className="arena-form">
              <TaskPicker tasks={tasks} picked={task} onPick={(id) => choose({ task: id })} />
              <fieldset>
                <legend>Setups</legend>
                {gone.length === 0 ? null : (
                  <p className="arena-notice">
                    A setup of this link is no longer available. Choose another.
                  </p>
                )}
                {rows.length === 0 ? null : (
                  <div className="arena-choices">
                    {rows.map((entry) => {
                      const key = setupKey(entry);
                      const recipe = recipeOf(entry);
                      const isChosen = chosen.has(key);
                      const variation = recipe !== undefined &&
                        isChosen && {
                          source: recipe,
                          catalog,
                          onUnauthorized,
                          onReady: (made: ArenaRecipeDto) => {
                            addSetup(made);
                            choose({ vary: "" });
                          },
                        };
                      const detail =
                        recipe === undefined
                          ? versionsLoading
                            ? `Loading version ${entry.recipe_version}…`
                            : `Version ${entry.recipe_version}, before the setup was changed`
                          : describeRecipe(recipe, catalog.providers).join(" · ");
                      return (
                        <div key={key} className="arena-choice">
                          <label className="arena-option">
                            <input
                              ref={(box) => {
                                if (box === null || added.current !== key) return;
                                added.current = "";
                                box.focus();
                              }}
                              type="checkbox"
                              checked={isChosen}
                              onChange={(event) =>
                                choose(event.target.checked ? { add: key } : { remove: key })
                              }
                            />
                            <span>
                              <strong>{names.get(key)}</strong>
                              {detail === "" ? null : <span className="arena-note">{detail}</span>}
                            </span>
                            {blocked.some((setup) => setupKey(setup) === key) ? (
                              <span className="arena-broken">Cannot run now</span>
                            ) : null}
                          </label>
                          {variation === false || (chosen.size > 1 && vary !== key) ? null : (
                            <div className="arena-actions">
                              {vary === key ? null : <WithoutButtons {...variation} />}
                              <button
                                type="button"
                                className="btn-secondary"
                                aria-expanded={vary === key}
                                onClick={() => choose({ vary: vary === key ? "" : key })}
                              >
                                {vary === key ? "Cancel" : "Compare a variation"}
                              </button>
                            </div>
                          )}
                          {variation !== false && vary === key ? (
                            <VariationForm {...variation} />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
                {isAdding ? (
                  <AddModel catalog={catalog} onReady={addSetup} onUnauthorized={onUnauthorized} />
                ) : null}
                <div className="arena-actions">
                  {rows.length === 0 ? null : (
                    <button
                      type="button"
                      className="btn-secondary"
                      aria-expanded={isAdding}
                      onClick={() => setIsAdding(!isAdding)}
                    >
                      {isAdding ? "Done" : "Add a model"}
                    </button>
                  )}
                  <ArenaLink to="/arena/setups/new" className="btn-secondary">
                    New setup
                  </ArenaLink>
                </div>
              </fieldset>
              <fieldset>
                <legend>Runs per setup</legend>
                <div className="arena-repeats">
                  {[...REPEATS, ...(REPEATS.includes(repeats) ? [] : [repeats])].map((option) => (
                    <label key={option} className="arena-option">
                      <input
                        type="radio"
                        name="arena-repeats"
                        checked={option === repeats}
                        onChange={() => choose({ repeats: option })}
                      />
                      <strong>{option}</strong>
                    </label>
                  ))}
                </div>
                <Fold label="Why repeat?">
                  <p>
                    The same setup does better on one run and worse on the next. Runs add up over
                    matches, so you can start with one.
                  </p>
                </Fold>
              </fieldset>
            </div>

            <aside className="arena-estimate" aria-labelledby="arena-estimate">
              {difference === null ? null : <p className="arena-difference">{difference}</p>}
              <h2 id="arena-estimate">Estimate</h2>
              {isTooMany ? (
                <p>Choose at most {ARENA_MAX_SETUPS_PER_MATCH} setups for one match.</p>
              ) : request === undefined || task === undefined ? (
                <p>Choose {task === undefined ? "a task" : "the setups"} to compare.</p>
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
                <Estimate
                  estimate={estimate}
                  isCurrent={isCurrent}
                  limit={formatDuration(task.time_limit_seconds * 1000)}
                />
              )}
              {blocked.map((setup) => (
                <div key={setupKey(setup)} className="arena-notice">
                  <p>
                    <strong>{setup.recipe_name} cannot run now.</strong> {setup.unavailable_reason}
                  </p>
                  <ArenaLink to={`/arena/setups/${setup.recipe_id}`}>Edit setup</ArenaLink>
                </div>
              ))}
              {isVarying ? (
                <p className="arena-note" id="arena-varying">
                  Add or cancel the variation first.
                </p>
              ) : chosen.size === 1 && request !== undefined ? (
                <p className="arena-note">One setup. Choose another to compare it with.</p>
              ) : null}
              <ErrorText>{error}</ErrorText>
              <div className="arena-estimate-actions">
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!canStart || running !== undefined}
                  aria-describedby={
                    isVarying
                      ? "arena-varying"
                      : running === undefined
                        ? undefined
                        : "arena-running"
                  }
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
                      confirm((match, options) =>
                        waitArenaMatch(match, options).then(() => "/arena"),
                      )
                    }
                  >
                    Use spare quota
                  </button>
                ) : null}
              </div>
            </aside>
          </div>
        </>
      )}
    </section>
  );
}
