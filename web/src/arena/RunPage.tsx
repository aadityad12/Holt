/** `/arena/:id/runs/:runId`: what one run did, wrote and used. */
import {
  arenaRunVerdict,
  type ArenaLimitDeltaDto,
  type ArenaRunDto,
  type ArenaRunEvidenceDto,
} from "@holt/shared";
import { useCallback, type KeyboardEvent, type ReactNode } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { ApiResponseError, fetchArenaRunEvidence } from "../api.js";
import { CheckIcon, CrossIcon } from "../components/icons.js";
import { LoadError } from "../components/LoadError.js";
import { contendersOf } from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  BackLink,
  DOLLARS_NOTE,
  isStopping,
  Loading,
  refusalText,
  Unloaded,
  useLoad,
  useMatch,
} from "./common.js";
import { CodeView, PlainText } from "./evidence.js";
import {
  blankReason,
  failureText,
  formatCount,
  formatDollars,
  formatDuration,
  formatPlan,
  plainText,
  plural,
  runCost,
  setupKey,
  taskTitle,
} from "./format.js";

const TABS = [
  ["code", "Code"],
  ["tests", "Tests"],
  ["steps", "Steps"],
  ["numbers", "Numbers"],
] as const;

/** What happened, in one line. */
export function runSentence(run: ArenaRunDto): string {
  const time = run.duration_ms === null ? "" : ` in ${formatDuration(run.duration_ms)}`;
  const cost = runCost(run);
  const spent = `${time}${cost === null ? "" : ` for ${formatDollars(cost)}`}`;
  const cases =
    run.cases_passed === null || run.cases_total === null
      ? undefined
      : { passed: run.cases_passed, total: run.cases_total };
  switch (arenaRunVerdict(run)) {
    case "passed":
      return cases === undefined
        ? `Passed the check${spent}.`
        : `Passed all ${plural(cases.total, "test case")}${spent}.`;
    case "failed":
      if (run.status === "timed_out") {
        return `Ran out of time${time.replace(" in ", " after ")}. ${
          cases === undefined
            ? "What it left does not count as passed."
            : `What it left passes ${cases.passed} of ${plural(cases.total, "test case")}.`
        }`;
      }
      return cases === undefined
        ? `Failed the check${spent}.`
        : `Passed ${cases.passed} of ${plural(cases.total, "test case")}${spent}.`;
    case "ungraded":
      return run.status === "timed_out"
        ? `Ran out of time${time.replace(" in ", " after ")}. No test judged what it left, so your votes do.`
        : `Finished${spent}. No test checks this task, so your votes judge it.`;
    case "broken":
      return `This run broke and does not count. ${failureText(run.failure)}`;
    case "active":
      return run.status === "queued" ? "This run has not started yet." : "This run is still going.";
    case "stopped":
      return `This run was ${run.status === "cancelled" ? "cancelled" : "cut off when Holt restarted"} and does not count.`;
  }
}

function Tests({
  evidence,
  checkPassed,
}: {
  evidence: ArenaRunEvidenceDto;
  /** Null when no check ran. */
  checkPassed: boolean | null;
}) {
  const cases = [...evidence.cases].sort((a, b) => Number(a.passed) - Number(b.passed));
  const output = evidence.check_output;
  if (cases.length === 0 && output === "") {
    return (
      <p className="arena-quiet">
        {checkPassed === null
          ? "No test ran on this result."
          : `The check ${checkPassed ? "passed" : "failed"}, and printed nothing.`}
      </p>
    );
  }
  return (
    <>
      {cases.length === 0 ? (
        <p className="arena-quiet">The check does not name its test cases. Its output is below.</p>
      ) : (
        <ul className="arena-cases">
          {cases.map((entry, index) => (
            <li key={index}>
              <span className="arena-state" data-verdict={entry.passed ? "passed" : "failed"}>
                {entry.passed ? <CheckIcon /> : <CrossIcon />}
                <span className="visually-hidden">{entry.passed ? "Passed" : "Failed"}</span>
              </span>
              {plainText(entry.name)}
            </li>
          ))}
        </ul>
      )}
      <h2 className="arena-section-title">Output of the check</h2>
      {output === "" ? (
        <p className="arena-quiet">The check printed nothing.</p>
      ) : (
        <>
          {evidence.check_output_cut ? (
            <p className="arena-notice">Only a part is shown. The output was too long.</p>
          ) : null}
          <PlainText text={output} isCode />
        </>
      )}
    </>
  );
}

const STEP_KINDS: Record<ArenaRunEvidenceDto["steps"][number]["kind"], string> = {
  text: "Said",
  tool: "Did",
  refused: "Refused",
  error: "Error",
};

const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function Steps({ evidence }: { evidence: ArenaRunEvidenceDto }) {
  if (evidence.steps.length === 0) return <p className="arena-quiet">No step was recorded.</p>;
  return (
    <>
      {evidence.steps_cut ? (
        <p className="arena-notice">Only a part of the steps is shown. There were too many.</p>
      ) : null}
      <ol className="arena-timeline">
        {evidence.steps.map((step, index) => (
          <li key={index} data-kind={step.kind}>
            <span className="arena-quiet">{clock(step.at)}</span>
            <span className="arena-step-kind">{STEP_KINDS[step.kind]}</span>
            <PlainText text={step.text} isCode={step.kind !== "text"} />
          </li>
        ))}
      </ol>
      {evidence.answer === "" ? null : (
        <>
          <h2 className="arena-section-title">Its last message</h2>
          <PlainText text={evidence.answer} />
        </>
      )}
    </>
  );
}

function Facts({ title, rows }: { title: string; rows: [string, ReactNode][] }) {
  return (
    <section aria-label={title}>
      <h2 className="arena-section-title">{title}</h2>
      <dl className="arena-facts">
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function limitText({
  before_percent,
  after_percent,
  delta_percent,
  blank_reason,
}: ArenaLimitDeltaDto) {
  return delta_percent === null
    ? `Unknown: ${blankReason(blank_reason)}`
    : `${formatPlan(delta_percent)}${
        before_percent === null || after_percent === null
          ? ""
          : ` (from ${formatPlan(before_percent)} to ${formatPlan(after_percent)})`
      }`;
}

function Numbers({ run }: { run: ArenaRunDto }) {
  const { usage } = run;
  const isRecorded = usage.usage_events > 0;
  const notRead = "Unknown: it could not be read";
  const count = (value: number | null) => (value === null ? notRead : formatCount(value));
  return (
    <div className="arena-numbers">
      <Facts
        title="Result"
        rows={[
          [
            "Test cases passed",
            run.cases_passed === null || run.cases_total === null
              ? "The check does not say"
              : `${run.cases_passed} of ${run.cases_total}`,
          ],
          ["Time", run.duration_ms === null ? "Unknown" : formatDuration(run.duration_ms)],
          ["Files changed", count(run.files_changed)],
          ["Lines added", count(run.lines_added)],
          ["Lines removed", count(run.lines_removed)],
          ["Questions it asked", formatCount(run.questions)],
          ["Commands it was refused", formatCount(run.refusals)],
          ["Times it stopped early", formatCount(run.stops)],
        ]}
      />
      <Facts
        title="Tokens and cost"
        rows={
          isRecorded
            ? [
                ["Read, new", formatCount(usage.input_tokens)],
                ["Read again from cache", formatCount(usage.cache_read_tokens)],
                [
                  "Written to cache",
                  formatCount(usage.cache_write_5m_tokens + usage.cache_write_1h_tokens),
                ],
                ["Written as an answer", formatCount(usage.output_tokens)],
                ["Written while thinking", formatCount(usage.reasoning_tokens)],
                [
                  "All tokens",
                  <strong key="all">
                    {usage.total_tokens === null ? "Unknown" : formatCount(usage.total_tokens)}
                  </strong>,
                ],
                ["Web searches", formatCount(usage.web_search_requests)],
                [
                  "Cost",
                  usage.cost_usd === null
                    ? "Unknown: Holt has no price for this model"
                    : `${formatDollars(usage.cost_usd)}${usage.unpriced_events > 0 ? ", without parts that have no price" : ""}`,
                ],
              ]
            : [["Usage", "Unknown: the tool reported none"]]
        }
      />
      <Facts
        title="Share of your plan"
        rows={[
          ["5-hour limit", limitText(run.limit_5h)],
          ["Weekly limit", limitText(run.limit_7d)],
        ]}
      />
      <Facts
        title="For looking it up"
        rows={[
          [
            "Started",
            run.started_at === null ? "Not yet" : new Date(run.started_at).toLocaleString(),
          ],
          ["Setup", `${run.recipe_id}, version ${run.recipe_version}`],
          ["Task version", run.task_version.slice(0, 12)],
          ["Session", run.session_id],
          ["Exit code of the check", run.check_exit_code ?? "None"],
          ...(run.failure === null ? [] : [["Failure", run.failure] as [string, ReactNode]]),
        ]}
      />
      <p className="arena-note">{DOLLARS_NOTE}</p>
    </div>
  );
}

export function RunPage({ catalog, onUnauthorized }: PageProps) {
  const { id = "", runId = "" } = useParams<{ id: string; runId: string }>();
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const loaded = useMatch(id, onUnauthorized);
  const { data: match } = loaded;
  // Turns true when the run ends, and only then is there something to ask for.
  const hasEvidence = match?.runs.find((entry) => entry.id === runId)?.has_evidence === true;
  const loadEvidence = useCallback(
    async (signal: AbortSignal) => {
      if (!hasEvidence) return null;
      return fetchArenaRunEvidence(runId, { signal, onUnauthorized }).catch((failure: unknown) => {
        // A run that left nothing behind is an answer, not a failure.
        if (failure instanceof ApiResponseError && failure.status === 404) return null;
        throw failure;
      });
    },
    [runId, hasEvidence, onUnauthorized],
  );
  const evidence = useLoad(loadEvidence);
  const back = { to: `/arena/${id}`, label: "Match" };
  const contenders = match === undefined ? [] : contendersOf(match, catalog.recipes);
  const runs = contenders.flatMap((entry) => entry.all);
  const at = runs.findIndex((run) => run.id === runId);
  const run = runs[at];
  if (match === undefined || run === undefined) {
    return (
      <Unloaded
        what="run"
        back={back}
        loaded={match === undefined ? loaded : { ...loaded, failure: new ApiResponseError(404) }}
      />
    );
  }

  const tab = TABS.find(([name]) => name === params.get("tab"))?.[0] ?? "code";
  const show = (name: string) => setParams({ tab: name }, { replace: true, state });
  const moveTab = (event: KeyboardEvent) => {
    const by = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (by === 0) return;
    event.preventDefault();
    const now = TABS.findIndex(([name]) => name === tab);
    const next = TABS[(now + by + TABS.length) % TABS.length]![0];
    show(next);
    document.getElementById(`arena-tab-${next}`)?.focus();
  };
  const name = contenders.find((entry) => entry.key === setupKey(run))!.name;
  const beside = (index: number, label: string) => {
    const other = runs[index];
    return other === undefined ? (
      <span className="btn-secondary" aria-disabled="true">
        {label}
      </span>
    ) : (
      <Link
        to={`/arena/${id}/runs/${other.id}?tab=${tab}`}
        state={state}
        replace
        className="btn-secondary"
      >
        {label}
      </Link>
    );
  };
  return (
    <section className="arena-stack" aria-labelledby="arena-run">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-run" className="page-title">
            {name}, run {run.repeat_number}
          </h1>
          <nav className="arena-actions" aria-label="Runs of this match">
            {beside(at - 1, "Previous run")}
            {beside(at + 1, "Next run")}
          </nav>
        </div>
        <p className="arena-meta">{taskTitle(run.task_id, catalog.tasks)}</p>
      </div>
      <p className="arena-run-line" data-verdict={arenaRunVerdict(run)}>
        {isStopping(match) && arenaRunVerdict(run) === "active"
          ? "This run is being stopped and will not count."
          : runSentence(run)}
      </p>
      <div>
        <div className="page-tabs" role="tablist" aria-label="This run" onKeyDown={moveTab}>
          {TABS.map(([entry, label]) => (
            <button
              key={entry}
              id={`arena-tab-${entry}`}
              type="button"
              role="tab"
              className="page-tab"
              aria-selected={entry === tab}
              aria-controls="arena-run-panel"
              tabIndex={entry === tab ? 0 : -1}
              onClick={() => show(entry)}
            >
              {label}
            </button>
          ))}
        </div>
        <div id="arena-run-panel" role="tabpanel" aria-labelledby={`arena-tab-${tab}`}>
          {tab === "numbers" ? (
            <Numbers run={run} />
          ) : evidence.failure !== undefined ? (
            <LoadError
              message={refusalText(evidence.failure, "Unable to load what this run left.")}
              onRetry={evidence.reload}
            />
          ) : evidence.data === undefined ? (
            <Loading>Loading what this run left…</Loading>
          ) : evidence.data === null ? (
            <p className="arena-quiet">
              {arenaRunVerdict(run) === "active"
                ? "This shows once the run has ended."
                : "This run left no code, tests or steps. Runs from before this version of Arena did not keep them."}
            </p>
          ) : (
            <>
              {evidence.data.error === null ? null : (
                <div className="arena-notice">
                  <p>{run.failure === "not_ready" ? "What Holt found:" : "The tool said:"}</p>
                  <PlainText text={evidence.data.error} isCode />
                </div>
              )}
              {tab === "code" ? (
                <CodeView diff={evidence.data.diff} isCut={evidence.data.diff_cut} />
              ) : tab === "tests" ? (
                <Tests evidence={evidence.data} checkPassed={run.check_passed} />
              ) : (
                <Steps evidence={evidence.data} />
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
