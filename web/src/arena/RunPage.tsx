/** `/arena/:id/runs/:runId`: what one run did, wrote and used. */
import { arenaRunVerdict, type ArenaLimitDeltaDto, type ArenaRunDto } from "@holt/shared";
import type { KeyboardEvent, ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ApiResponseError } from "../api.js";
import { contendersOf } from "./answer.js";
import type { PageProps } from "./ArenaPage.js";
import {
  BackLink,
  DOLLARS_NOTE,
  Fold,
  isStopping,
  Unloaded,
  useMatch,
  useQuery,
} from "./common.js";
import { Evidence, runSentence, useEvidence } from "./evidence.js";
import { blankReason, formatCount, formatDollars, formatPlan, taskTitle } from "./format.js";

const TABS = [
  ["code", "Code"],
  ["answer", "Answer"],
  ["tests", "Tests"],
  ["steps", "Steps"],
  ["usage", "Usage"],
] as const;

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="arena-facts">
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const limitText = ({
  before_percent: before,
  after_percent: after,
  delta_percent,
  blank_reason,
}: ArenaLimitDeltaDto): string =>
  delta_percent === null
    ? `Unknown: ${blankReason(blank_reason)}`
    : before === null || after === null
      ? formatPlan(delta_percent)
      : `From ${formatPlan(before)} to ${formatPlan(after)}`;

function Usage({ run }: { run: ArenaRunDto }) {
  const { usage, limit_5h, limit_7d } = run;
  const isRecorded = usage.usage_events > 0;
  const share = ({ delta_percent }: ArenaLimitDeltaDto) =>
    delta_percent === null ? "Unknown" : formatPlan(delta_percent);
  const limits = [limitText(limit_5h), limitText(limit_7d)] as const;
  const events: [string, number][] = [
    ["Questions it asked", run.questions],
    ["Commands it was refused", run.refusals],
    ["Times it stopped early", run.stops],
  ];
  const counts = (isZero: boolean) =>
    events
      .filter(([, count]) => (count === 0) === isZero)
      .map(([name, count]): [string, string] => [name, formatCount(count)]);
  return (
    <div className="arena-usage">
      <Facts
        rows={[
          [
            "Tokens",
            !isRecorded
              ? "Unknown: the tool reported none"
              : usage.total_tokens === null
                ? "Unknown"
                : formatCount(usage.total_tokens),
          ],
          [
            "API cost",
            !isRecorded
              ? "Unknown"
              : usage.cost_usd === null
                ? "Unknown: Holt has no price for this model"
                : `${formatDollars(usage.cost_usd)}${usage.unpriced_events > 0 ? ", without parts that have no price" : ""}`,
          ],
          ["5-hour limit", share(limit_5h)],
          ["Weekly limit", share(limit_7d)],
          ...counts(false),
        ]}
      />
      {isRecorded ? (
        <Fold label="Token breakdown">
          <Facts
            rows={[
              ["New input", formatCount(usage.input_tokens)],
              ["Cached reads", formatCount(usage.cache_read_tokens)],
              [
                "Cache writes",
                formatCount(usage.cache_write_5m_tokens + usage.cache_write_1h_tokens),
              ],
              ["Output", formatCount(usage.output_tokens)],
              ["Reasoning", formatCount(usage.reasoning_tokens)],
              ["Web searches", formatCount(usage.web_search_requests)],
            ]}
          />
          <p className="arena-note">{DOLLARS_NOTE}</p>
        </Fold>
      ) : null}
      <Fold label="Plan details">
        <Facts
          rows={
            limits[0] === limits[1]
              ? [["Both limits", limits[0]]]
              : [
                  ["5-hour limit", limits[0]],
                  ["Weekly limit", limits[1]],
                ]
          }
        />
      </Fold>
      <Fold label="Run details">
        <Facts
          rows={[
            ...counts(true),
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
      </Fold>
    </div>
  );
}

export function RunPage({ catalog, onUnauthorized }: PageProps) {
  const { id = "", runId = "" } = useParams<{ id: string; runId: string }>();
  const { state } = useLocation();
  const navigate = useNavigate();
  const [query, change] = useQuery();
  const loaded = useMatch(id, onUnauthorized);
  const { data: match } = loaded;
  const contender =
    match === undefined
      ? undefined
      : contendersOf(match, catalog.recipes).find(({ all }) => all.some((run) => run.id === runId));
  const runs = contender?.all ?? [];
  const at = runs.findIndex((entry) => entry.id === runId);
  const run = runs[at];
  const evidence = useEvidence(run, onUnauthorized);
  const back = { to: `/arena/${id}`, label: "Match" };
  if (match === undefined || contender === undefined || run === undefined) {
    return (
      <Unloaded
        what="run"
        back={back}
        loaded={match === undefined ? loaded : { ...loaded, failure: new ApiResponseError(404) }}
      />
    );
  }

  const verdict = arenaRunVerdict(run);
  const tabs = TABS.filter(([name]) => name !== "tests" || verdict !== "ungraded");
  const tab = tabs.find(([name]) => name === query.get("tab"))?.[0] ?? "code";
  const moveTab = (event: KeyboardEvent) => {
    const now = tabs.findIndex(([name]) => name === tab);
    const to = { ArrowRight: now + 1, ArrowLeft: now - 1, Home: 0, End: -1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs.at(to % tabs.length)![0];
    change({ tab: next });
    document.getElementById(`arena-tab-${next}`)?.focus();
  };
  // Stays in place at the ends, so that the focus does too.
  const beside = (index: number, label: string) => {
    const other = index < 0 ? undefined : runs[index];
    return (
      <button
        type="button"
        className="btn-secondary"
        aria-disabled={other === undefined}
        onClick={() => {
          if (other !== undefined)
            navigate(
              { pathname: `/arena/${id}/runs/${other.id}`, search: query.toString() },
              { replace: true, state },
            );
        }}
      >
        {label}
      </button>
    );
  };
  return (
    <section className="arena-stack" aria-labelledby="arena-run">
      <div>
        <BackLink {...back} />
        <div className="arena-head">
          <h1 id="arena-run" className="page-title">
            {contender.name}
            {runs.length === 1 ? "" : `, run ${run.repeat_number} of ${runs.length}`}
          </h1>
          {runs.length === 1 ? null : (
            <nav className="arena-actions" aria-label={`Runs of ${contender.name}`}>
              {beside(at - 1, "Previous")}
              {beside(at + 1, "Next")}
            </nav>
          )}
        </div>
        <p className="arena-meta">{taskTitle(run.task_id, catalog.tasks)}</p>
      </div>
      <p className="arena-run-line" data-verdict={verdict}>
        {isStopping(match) && verdict === "active"
          ? "This run is being stopped and will not count."
          : runSentence(run)}
      </p>
      {run.has_evidence ? (
        <div>
          <div className="page-tabs" role="tablist" aria-label="This run" onKeyDown={moveTab}>
            {tabs.map(([entry, label]) => (
              <button
                key={entry}
                id={`arena-tab-${entry}`}
                type="button"
                role="tab"
                className="page-tab"
                aria-selected={entry === tab}
                aria-controls="arena-run-panel"
                tabIndex={entry === tab ? 0 : -1}
                onClick={() => change({ tab: entry })}
              >
                {label}
              </button>
            ))}
          </div>
          <div
            id="arena-run-panel"
            role="tabpanel"
            aria-labelledby={`arena-tab-${tab}`}
            tabIndex={0}
          >
            {tab === "usage" ? (
              <Usage run={run} />
            ) : (
              <Evidence run={run} part={tab} loaded={evidence} />
            )}
          </div>
        </div>
      ) : verdict === "active" ? (
        <p className="arena-quiet">Code, answer and steps show when the run has ended.</p>
      ) : (
        <div className="arena-stack">
          {verdict === "broken" || verdict === "stopped" ? null : (
            <p className="arena-quiet">Code, answer and steps weren’t saved for this run.</p>
          )}
          <Usage run={run} />
        </div>
      )}
    </section>
  );
}
