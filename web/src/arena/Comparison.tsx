/** What two setups of a match made, beside each other: the same run and the same part of both. */
import {
  arenaRunVerdict,
  type ArenaMatchDetailDto,
  type ArenaRunDto,
  type ArenaTaskSummaryDto,
} from "@holt/shared";
import type { Contender } from "./answer.js";
import { ArenaLink, Segments, useQuery, type AuthProps } from "./common.js";
import { Evidence, runSentence, RunState, useEvidence, type Part } from "./evidence.js";
import { formatDollars, formatDuration, runCost, runLabel } from "./format.js";

const SIDES = ["left", "right"] as const;
const PARTS = [
  ["code", "Code"],
  ["answer", "Answer"],
  ["tests", "Tests"],
] as const satisfies readonly (readonly [Part, string])[];

function Work({
  run,
  part,
  hasNumbers,
  name,
  onUnauthorized,
}: AuthProps & { run: ArenaRunDto; part: Part; hasNumbers: boolean; name: string }) {
  const loaded = useEvidence(run, onUnauthorized);
  const verdict = arenaRunVerdict(run);
  const counts = verdict === "passed" || verdict === "failed" || verdict === "ungraded";
  const cost = runCost(run);
  return (
    <>
      <p className="arena-work-line">
        <RunState run={run} />
        {counts && hasNumbers ? (
          <span className="arena-quiet">
            {[
              ...(cost === null ? [] : [formatDollars(cost)]),
              ...(run.duration_ms === null ? [] : [formatDuration(run.duration_ms)]),
            ].join(" · ")}
          </span>
        ) : null}
        {verdict === "active" ? null : (
          <ArenaLink
            to={`/arena/${run.match_id}/runs/${run.id}?tab=${run.has_evidence ? "steps" : "usage"}`}
            aria-label={`Steps and usage of ${name}, run ${run.repeat_number}`}
          >
            Steps and usage
          </ArenaLink>
        )}
      </p>
      {counts ? null : <p>{runSentence(run)}</p>}
      {counts || run.has_evidence ? <Evidence run={run} part={part} loaded={loaded} /> : null}
    </>
  );
}

export function Comparison({
  match,
  contenders,
  task,
  onUnauthorized,
}: AuthProps & {
  match: ArenaMatchDetailDto;
  contenders: readonly Contender[];
  task: ArenaTaskSummaryDto | undefined;
}) {
  const [query, change] = useQuery();
  const sides = contenders.length === 1 ? SIDES.slice(0, 1) : SIDES;
  const slots = sides.map((side, index) => {
    const key = query.get(side) ?? contenders[index]!.key;
    return { side, key, contender: contenders.find((entry) => entry.key === key) };
  });
  const repeat = query.get("run") ?? "1";
  const runOf = (contender: Contender | undefined, number: string) =>
    contender?.all.find((run) => String(run.repeat_number) === number);
  const hasCheck = task?.has_check ?? match.runs.some((run) => run.check_passed !== null);
  const parts = PARTS.filter(([part]) => part !== "tests" || hasCheck);
  // Unknown is not none, so only a match that is known to have changed nothing starts elsewhere.
  const usual = match.runs.some((run) => run.has_evidence && run.files_changed !== 0)
    ? "code"
    : "answer";
  const part = parts.find(([entry]) => entry === query.get("tab"))?.[0] ?? usual;
  const seen = query.get("side") === "right" && slots.length > 1 ? "right" : "left";

  return (
    <section className="arena-compare" aria-label="What they made">
      <div className="arena-compare-bar">
        <Segments
          label="What to show"
          options={parts.map(([id, text]) => ({ id, text }))}
          value={part}
          onPick={(tab) => change({ tab })}
        />
        {match.repeats === 1 ? null : (
          <div className="arena-repeats-bar">
            <span className="arena-note">
              Run {repeat} of {match.repeats}
            </span>
            <Segments
              label="Run"
              options={Array.from({ length: match.repeats }, (_, index) => {
                const id = String(index + 1);
                const runs = slots.flatMap(({ contender }) => {
                  const run = runOf(contender, id);
                  return run === undefined ? [] : [{ run, name: contender!.name }];
                });
                return {
                  id,
                  text: (
                    <>
                      {id}
                      {runs.map(({ run }) => (
                        <span key={run.id} data-verdict={arenaRunVerdict(run)} />
                      ))}
                    </>
                  ),
                  name: `Run ${id}: ${runs.map(({ run, name }) => `${name} ${runLabel(run)}`).join(", ")}`,
                };
              })}
              value={repeat}
              onPick={(run) => change({ run })}
            />
          </div>
        )}
      </div>
      {slots.length === 1 ? null : (
        <Segments
          label="Setup to show"
          className="arena-side-switch"
          options={slots.map(({ side, contender }) => ({
            id: side,
            text: contender?.name ?? "Another setup",
          }))}
          value={seen}
          onPick={(side) => change({ side })}
        />
      )}
      <div className="arena-sides" data-side={seen}>
        {slots.map(({ side, key, contender }, index) => {
          const run = runOf(contender, repeat);
          const other = slots[1 - index]?.key;
          return (
            <section key={side} data-which={side} aria-label={contender?.name ?? "Another setup"}>
              {contenders.length < 3 && contender !== undefined ? (
                <h3>{contender.name}</h3>
              ) : (
                <label className="arena-field">
                  <span className="visually-hidden">
                    {index === 0 ? "First setup to compare" : "Second setup to compare"}
                  </span>
                  <select value={key} onChange={(event) => change({ [side]: event.target.value })}>
                    {contender === undefined ? <option value={key}>Choose a setup</option> : null}
                    {contenders.map((entry) => (
                      <option key={entry.key} value={entry.key} disabled={entry.key === other}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {contender === undefined ? (
                <p className="arena-quiet">This setup is not in this match.</p>
              ) : run === undefined ? (
                <p className="arena-quiet">This setup has no run {repeat}.</p>
              ) : (
                <Work
                  run={run}
                  part={part}
                  hasNumbers={match.repeats > 1 || contenders.length === 1}
                  name={contender.name}
                  onUnauthorized={onUnauthorized}
                />
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}
