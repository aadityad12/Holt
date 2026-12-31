/** `/arena/tasks/new`: a task from the owner's own work. */
import {
  ARENA_TASK_KINDS,
  ARENA_TASK_TIERS,
  arenaCreateTaskRequestSchema,
  type ArenaTaskKind,
  type ArenaTaskTier,
} from "@holt/shared";
import { useCallback, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { createArenaTask, fetchProjects } from "../api.js";
import type { PageProps } from "./ArenaPage.js";
import { BackLink, ErrorText, useAction, useLoad, useOrigin } from "./common.js";
import {
  FileList,
  namelessFile,
  SelectField,
  TextField,
  useProblem,
  type FileDraft,
} from "./fields.js";
import { formatDuration, KINDS, TIERS } from "./format.js";

const TIME_LIMITS = [5, 10, 15, 30, 60, 120];

/**
 * The program and its arguments as typed. Quotes keep words together; nothing else is special,
 * since no shell runs it. Undefined when a quote is left open.
 */
export function splitCommand(text: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (const letter of text.trim()) {
    if (quote !== "") {
      if (letter === quote) quote = "";
      else word += letter;
    } else if (letter === '"' || letter === "'") {
      quote = letter;
      word ??= "";
    } else if (/\s/.test(letter)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + letter;
    }
  }
  if (word !== undefined) words.push(word);
  return quote === "" ? words : undefined;
}

/** What is wrong with a field that the server would refuse. */
function problemText(
  field: string,
  {
    instructions,
    check_command: words,
  }: { instructions: string; check_command?: string[] | null | undefined },
): string {
  switch (field) {
    case "title":
      return "Give the task a title.";
    case "start_at":
      return "Start at must be a branch, a tag or a commit.";
    case "instructions":
      return instructions === "" ? "Say what to do." : "This text is too long for a task.";
    case "check_command":
      if (words == null) return "The command has a quote that is not closed.";
      if (words.length === 0) return "Enter a command or choose to compare the results yourself.";
      return words.length > 32
        ? `The command has ${words.length} parts, and 32 are the most. Put it in a script of the project.`
        : "A part of the command is empty or too long.";
    case "hidden_files":
      return "The path or the content of a hidden file is too long.";
    default:
      return "Holt cannot take this task as it is.";
  }
}

export function NewTask({ catalog, updateCatalog, onUnauthorized }: PageProps) {
  const navigate = useNavigate();
  const { to, state } = useOrigin({ to: "/arena/tasks", label: "Tasks" });
  const [origin, choices] = to.split("?");
  const isForMatch = origin === "/arena/new";
  const { busy, error, setError, run } = useAction();
  const { data: projects, failure } = useLoad(
    useCallback(
      (signal: AbortSignal) => fetchProjects({ signal, onUnauthorized }),
      [onUnauthorized],
    ),
  );
  const [picked, setPicked] = useState("");
  const [startAt, setStartAt] = useState("HEAD");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [instructions, setInstructions] = useState("");
  const [kind, setKind] = useState<ArenaTaskKind>("bulk-implementation");
  const [tier, setTier] = useState<ArenaTaskTier>("S");
  const [minutes, setMinutes] = useState(10);
  const [isChecked, setIsChecked] = useState(false);
  const [command, setCommand] = useState("");
  const [hidden, setHidden] = useState<FileDraft[]>([]);
  const { form, problem, setProblem } = useProblem();
  const projectId = picked === "" ? (projects?.[0]?.id ?? "") : picked;

  const save = (event: FormEvent) => {
    event.preventDefault();
    const check = isChecked ? splitCommand(command) : null;
    const asked = {
      title: title.trim(),
      summary: summary.trim(),
      tier,
      kind,
      time_limit_seconds: minutes * 60,
      project_id: projectId,
      start_at: startAt.trim(),
      instructions: instructions.trim(),
      check_command: check,
      hidden_files: isChecked ? hidden.filter(({ path }) => path.trim() !== "") : [],
    };
    const request = arenaCreateTaskRequestSchema.safeParse(asked);
    const nameless = isChecked ? namelessFile(hidden) : -1;
    const field = request.success ? "" : String(request.error.issues[0]?.path[0]);
    setError(field === "hidden_files" ? problemText(field, asked) : "");
    setProblem(
      field !== ""
        ? { field, text: problemText(field, asked) }
        : nameless !== -1
          ? { field: `hidden-${nameless}`, text: "Give this file a path in the project." }
          : undefined,
    );
    if (!request.success || nameless !== -1) return;
    run(
      () =>
        createArenaTask(request.data, { onUnauthorized }).then(({ task }) => {
          updateCatalog({ tasks: catalog.tasks && [...catalog.tasks, task] });
          if (!isForMatch) {
            navigate(`/arena/tasks/${task.id}`, { replace: true });
            return;
          }
          const params = new URLSearchParams(choices);
          params.set("task", task.id);
          navigate(`/arena/new?${params.toString()}`, { state });
        }),
      "Unable to make the task.",
    );
  };
  return (
    <section aria-labelledby="arena-new-task">
      <BackLink to="/arena/tasks" label="Tasks" />
      <h1 id="arena-new-task" className="page-title">
        New task
      </h1>
      {projects === undefined || projects.length === 0 ? (
        <p>
          {failure !== undefined ? (
            "Your projects could not be loaded. Reload the page to try again."
          ) : projects === undefined ? (
            "Loading your projects…"
          ) : (
            <>
              <Link to="/new">Start a chat</Link> in a project to use it here.
            </>
          )}
        </p>
      ) : (
        <form ref={form} className="arena-form" onSubmit={save} noValidate>
          <fieldset>
            <div className="arena-pair">
              <SelectField label="Project" value={projectId} onChange={setPicked}>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </SelectField>
              <TextField
                label="Start at"
                note="Branch, tag or commit. Only committed files are included."
                value={startAt}
                onChange={setStartAt}
                name="start_at"
                problem={problem}
              />
            </div>
            <TextField
              label="Title"
              maxLength={120}
              value={title}
              onChange={setTitle}
              name="title"
              problem={problem}
            />
            <TextField
              label="Instructions"
              note="Each setup receives these instructions and works unattended."
              rows={7}
              value={instructions}
              onChange={setInstructions}
              name="instructions"
              problem={problem}
            />
          </fieldset>

          <fieldset>
            <legend>Check</legend>
            <div className="arena-choices">
              <label className="arena-option">
                <input
                  type="radio"
                  name="arena-check"
                  checked={!isChecked}
                  onChange={() => setIsChecked(false)}
                />
                <strong>Compare the results myself</strong>
              </label>
              <label className="arena-option">
                <input
                  type="radio"
                  name="arena-check"
                  checked={isChecked}
                  onChange={() => setIsChecked(true)}
                />
                <strong>Run a command</strong>
              </label>
            </div>
            {isChecked ? (
              <>
                <TextField
                  label="Command"
                  note="Runs after each setup finishes, with the programs on this machine. It can use the network and must succeed within a minute."
                  isCode
                  placeholder="node --test"
                  value={command}
                  onChange={setCommand}
                  name="check_command"
                  problem={problem}
                />
                <FileList
                  label="Hidden files"
                  note="Added only for the check. No setup sees them."
                  placeholder="test/hidden.test.mjs"
                  files={hidden}
                  onChange={setHidden}
                  name="hidden"
                  problem={problem}
                />
              </>
            ) : null}
            <SelectField
              label="Time limit per run"
              value={minutes}
              onChange={(value) => setMinutes(Number(value))}
            >
              {TIME_LIMITS.map((entry) => (
                <option key={entry} value={entry}>
                  {formatDuration(entry * 60_000)}
                </option>
              ))}
            </SelectField>
          </fieldset>

          <details className="arena-fold">
            <summary>Task details</summary>
            <div className="arena-file">
              <TextField
                label="Summary (optional)"
                maxLength={300}
                value={summary}
                onChange={setSummary}
              />
              <div className="arena-pair">
                <SelectField
                  label="Kind"
                  value={kind}
                  onChange={(value) => setKind(value as ArenaTaskKind)}
                >
                  {ARENA_TASK_KINDS.map((entry) => (
                    <option key={entry} value={entry}>
                      {KINDS[entry]}
                    </option>
                  ))}
                </SelectField>
                <SelectField
                  label="Size"
                  value={tier}
                  onChange={(value) => setTier(value as ArenaTaskTier)}
                >
                  {ARENA_TASK_TIERS.map((entry) => (
                    <option key={entry} value={entry}>
                      {TIERS[entry]}
                    </option>
                  ))}
                </SelectField>
              </div>
            </div>
          </details>
          <ErrorText>{error}</ErrorText>
          <div className="arena-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "Saving…" : isForMatch ? "Use this task" : "Save task"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
