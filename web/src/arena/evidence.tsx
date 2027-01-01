/** What a run did and left behind. An agent wrote or caused all of it: nothing in it is HTML. */
import { arenaRunVerdict, type ArenaRunDto, type ArenaRunEvidenceDto } from "@holt/shared";
import { useCallback, useMemo, useState } from "react";
import { ApiResponseError } from "../api.js";
import { fetchArenaRunEvidence } from "../api/arena.js";
import { DiffView } from "../components/DiffView.js";
import { CheckIcon, CrossIcon } from "../components/icons.js";
import { LoadError } from "../components/LoadError.js";
import { Fold, Loading, Paper, refusalText, useLoad, type Loaded } from "./common.js";
import {
  failureText,
  formatDollars,
  formatDuration,
  plainText,
  plural,
  runCost,
  runLabel,
} from "./format.js";

/** The result of a run as a mark and words, so that its colour is never the only sign. */
export function RunState({ run }: { run: ArenaRunDto }) {
  const verdict = arenaRunVerdict(run);
  return (
    <span className="arena-state" data-verdict={verdict}>
      {verdict === "passed" ? <CheckIcon /> : verdict === "failed" ? <CrossIcon /> : null}
      {runLabel(run)}
    </span>
  );
}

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
        ? `Ran out of time${time.replace(" in ", " after ")}, without an automated check.`
        : `Finished${spent}, without an automated check.`;
    case "broken":
      return `This run broke and does not count. ${failureText(run.failure)}`;
    case "active":
      return run.status === "queued" ? "This run has not started yet." : "This run is still going.";
    case "stopped":
      return `This run was ${run.status === "cancelled" ? "cancelled" : "cut off when Holt restarted"} and does not count.`;
  }
}

interface FileDiff {
  path: string;
  added: number;
  removed: number;
  /** The hunks, without the lines that name the file. */
  text: string;
}

/** A unified diff by file. Text before the first `diff --git` is one part without a path. */
export function splitDiff(diff: string): FileDiff[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.trim() !== "")
    .map((part) => {
      const lines = part.replace(/\n$/, "").split("\n");
      const start = lines.findIndex((line) => line.startsWith("@@"));
      const head = start === -1 ? lines : lines.slice(0, start);
      const body = start === -1 ? [] : lines.slice(start);
      const named = (mark: string) =>
        head
          .find((line) => line.startsWith(mark))
          ?.slice(mark.length)
          .split("\t")[0];
      return {
        path: named("+++ b/") ?? named("--- a/") ?? / b\/(.*)$/.exec(lines[0]!)?.[1] ?? "",
        added: body.filter((line) => line.startsWith("+")).length,
        removed: body.filter((line) => line.startsWith("-")).length,
        // A file that was only renamed or is not text has no hunks: its head says so.
        text: (start === -1 ? head.filter((line) => !line.startsWith("diff --git ")) : body).join(
          "\n",
        ),
      };
    });
}

/** With more lines than this, the first file starts closed like the others. */
const MANY_LINES = 500;

/** The changes, a part for each file. */
function Code({ evidence, run }: { evidence: ArenaRunEvidenceDto; run: ArenaRunDto }) {
  const { files, shown } = useMemo(() => {
    const parts = splitDiff(plainText(evidence.diff));
    return {
      files: parts,
      shown: parts.reduce((sum, { text }) => sum + text.split("\n").length, 0),
    };
  }, [evidence.diff]);
  const changed = (run.lines_added ?? 0) + (run.lines_removed ?? 0);
  if (files.length === 0) {
    const isTold = run.files_changed === 0 && evidence.answer !== "";
    return (
      <>
        <p className="arena-quiet">
          {run.files_changed === 0 ? "No files changed." : "No saved changes."}
          {isTold ? " Its last message:" : ""}
        </p>
        {isTold ? <Paper>{plainText(evidence.answer)}</Paper> : null}
      </>
    );
  }
  return (
    <div className="arena-code-view">
      {evidence.diff_cut ? (
        <p className="arena-notice">Only the first part is shown. The rest was too long.</p>
      ) : null}
      {files.length === 1 || run.files_changed === null ? null : (
        <p className="arena-note">
          {plural(run.files_changed, "file")} changed{" "}
          <Lines added={run.lines_added ?? 0} removed={run.lines_removed ?? 0} />
        </p>
      )}
      {files.map((file, index) => (
        <ChangedFile
          key={index}
          file={file}
          startsOpen={index === 0 && Math.max(shown, changed) <= MANY_LINES}
        />
      ))}
    </div>
  );
}

function ChangedFile({ file, startsOpen }: { file: FileDiff; startsOpen: boolean }) {
  const [isOpen, setIsOpen] = useState(startsOpen);
  return (
    <details open={isOpen} onToggle={(event) => setIsOpen(event.currentTarget.open)}>
      <summary>
        <span className="arena-code">{file.path === "" ? "Changes" : file.path}</span>
        <Lines added={file.added} removed={file.removed} />
      </summary>
      {isOpen ? <DiffView diff={file.text} label={`Changes in ${file.path}`} /> : null}
    </details>
  );
}

function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="arena-lines">
      <span data-kind="added">+{added}</span> <span data-kind="removed">−{removed}</span>
      <span className="visually-hidden">
        {plural(added, "line")} added, {removed} removed
      </span>
    </span>
  );
}

function Cases({ cases }: { cases: ArenaRunEvidenceDto["cases"] }) {
  return (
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
  );
}

function Tests({ evidence, run }: { evidence: ArenaRunEvidenceDto; run: ArenaRunDto }) {
  const { cases, check_output: text } = evidence;
  const failed = cases.filter(({ passed }) => !passed);
  const passed = cases.filter((entry) => entry.passed);
  const output =
    text === "" ? null : (
      <>
        {evidence.check_output_cut ? (
          <p className="arena-notice">Only a part is shown. The output was too long.</p>
        ) : null}
        <PlainText text={text} isCode />
      </>
    );
  if (cases.length === 0)
    return (
      output ?? (
        <p className="arena-quiet">
          {run.check_passed === null
            ? "No test ran on this result."
            : `The check ${run.check_passed ? "passed" : "failed"}, and printed nothing.`}
        </p>
      )
    );
  return (
    <>
      {failed.length === 0 ? (
        <Cases cases={passed} />
      ) : (
        <>
          <Cases cases={failed} />
          {passed.length === 0 ? null : (
            <Fold label={`Passed (${passed.length})`}>
              <Cases cases={passed} />
            </Fold>
          )}
        </>
      )}
      {output === null ? null : <Fold label="Check output">{output}</Fold>}
    </>
  );
}

const STEP_KINDS: Record<ArenaRunEvidenceDto["steps"][number]["kind"], string | null> = {
  text: "Message",
  tool: null,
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
            <div>
              {STEP_KINDS[step.kind] === null ? null : (
                <span className="arena-step-kind">{STEP_KINDS[step.kind]}</span>
              )}
              {step.kind === "refused" ? (
                <Refusal text={step.text} />
              ) : (
                <StepText text={step.text} isCode={step.kind !== "text"} />
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

/** The reason is the first line of a refused step, and what it asked for is the rest. */
function Refusal({ text }: { text: string }) {
  const [reason = "", ...call] = text.split("\n");
  return (
    <>
      <StepText text={reason} />
      {call.length === 0 ? null : (
        <Fold label="Show command">
          <PlainText text={call.join("\n")} isCode />
        </Fold>
      )}
    </>
  );
}

const STEP_LINES = 6;
const STEP_LETTERS = 600;

/** The start of a long step, and all of it on request. */
function StepText({ text, isCode = false }: { text: string; isCode?: boolean }) {
  const [isOpen, setIsOpen] = useState(false);
  const start = text.split("\n", STEP_LINES).join("\n").slice(0, STEP_LETTERS);
  if (start.length >= text.trimEnd().length) return <PlainText text={text} isCode={isCode} />;
  return (
    <>
      {isOpen ? null : <PlainText text={`${start}…`} isCode={isCode} />}
      <Fold label="Show all" onOpen={setIsOpen}>
        <PlainText text={text} isCode={isCode} />
      </Fold>
    </>
  );
}

/** Text as it was written, with its own line breaks. */
function PlainText({ text, isCode = false }: { text: string; isCode?: boolean }) {
  return <pre className={isCode ? "arena-text arena-code" : "arena-text"}>{plainText(text)}</pre>;
}

export type Part = "code" | "answer" | "tests" | "steps";

/** What a run left, once it has ended. Null when nothing was saved. */
export function useEvidence(
  run: ArenaRunDto | undefined,
  onUnauthorized: () => void,
): Loaded<ArenaRunEvidenceDto | null> {
  const id = run?.has_evidence === true ? run.id : undefined;
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (id === undefined) return null;
      return fetchArenaRunEvidence(id, { signal, onUnauthorized }).catch((failure: unknown) => {
        // A run that left nothing behind is an answer, not a failure.
        if (failure instanceof ApiResponseError && failure.status === 404) return null;
        throw failure;
      });
    },
    [id, onUnauthorized],
  );
  return useLoad(load);
}

export function Evidence({
  run,
  part,
  loaded: { data: evidence, failure, reload },
}: {
  run: ArenaRunDto;
  part: Part;
  loaded: ReturnType<typeof useEvidence>;
}) {
  if (failure !== undefined)
    return (
      <LoadError
        message={refusalText(failure, "Unable to load what this run left.")}
        onRetry={reload}
      />
    );
  if (evidence === undefined) return <Loading>Loading what this run left…</Loading>;
  if (evidence === null)
    return <p className="arena-quiet">Code, answer and steps weren’t saved for this run.</p>;
  return (
    <>
      {evidence.error === null ? null : (
        <div className="arena-notice">
          <p>{run.failure === "not_ready" ? "What Holt found:" : "The tool said:"}</p>
          <PlainText text={evidence.error} isCode />
        </div>
      )}
      {part === "code" ? (
        <Code key={run.id} evidence={evidence} run={run} />
      ) : part === "tests" ? (
        <Tests evidence={evidence} run={run} />
      ) : part === "steps" ? (
        <Steps evidence={evidence} />
      ) : evidence.answer === "" ? (
        <p className="arena-quiet">It ended without a message.</p>
      ) : (
        <Paper>{plainText(evidence.answer)}</Paper>
      )}
    </>
  );
}
