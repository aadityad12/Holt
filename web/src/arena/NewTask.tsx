/** `/arena/tasks/new`: a task from the owner's own work. */
import {
  ARENA_TASK_KINDS,
  ARENA_TASK_TIERS,
  arenaCreateTaskRequestSchema,
  type ArenaTaskKind,
  type ArenaTaskTier,
} from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { createArenaTask, fetchProjects } from "../api.js";
import type { PageProps } from "./ArenaPage.js";
import { BackLink, ErrorText, useAction, useLoad } from "./common.js";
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
      if (words.length === 0)
        return "Give the command that must succeed, or choose your own votes.";
      return words.length > 32
        ? `The command has ${words.length} parts, and 32 are the most. Put it in a script of the project.`
        : "A part of the command is empty or too long.";
    case "hidden_files":
      return "The path or the content of a hidden file is too long.";
    default:
      return "Holt cannot take this task as it is.";
  }
}

type Judge = "command" | "votes";

export function NewTask({ reloadCatalog, onUnauthorized }: PageProps) {
  const navigate = useNavigate();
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
  const [judge, setJudge] = useState<Judge>("command");
  const [command, setCommand] = useState("");
  const [hidden, setHidden] = useState<{ path: string; content: string }[]>([]);
  /** The field that kept the task from being saved. */
  const [problem, setProblem] = useState<{ field: string; text: string }>();
  const form = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    if (problem !== undefined)
      form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
  }, [problem]);
  const projectId = picked === "" ? (projects?.[0]?.id ?? "") : picked;

  const change = (index: number, over: Partial<(typeof hidden)[number]>) =>
    setHidden(hidden.map((file, at) => (at === index ? { ...file, ...over } : file)));

  const save = (event: FormEvent) => {
    event.preventDefault();
    const check = judge === "votes" ? null : splitCommand(command);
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
      hidden_files: judge === "votes" ? [] : hidden.filter(({ path }) => path.trim() !== ""),
    };
    const request = arenaCreateTaskRequestSchema.safeParse(asked);
    if (!request.success) {
      const field = String(request.error.issues[0]?.path[0]);
      setError("");
      setProblem({ field, text: problemText(field, asked) });
      return;
    }
    setProblem(undefined);
    run(
      () =>
        createArenaTask(request.data, { onUnauthorized }).then(({ task }) => {
          reloadCatalog();
          navigate(`/arena/tasks/${task.id}`, { replace: true });
        }),
      "Unable to make the task.",
    );
  };
  const mark = (field: string) =>
    problem?.field === field ? { "aria-invalid": true, "aria-describedby": "arena-problem" } : {};
  const problemOf = (field: string) =>
    problem?.field === field ? <ErrorText id="arena-problem">{problem.text}</ErrorText> : null;

  return (
    <section aria-labelledby="arena-new-task">
      <BackLink to="/arena/tasks" label="Tasks" />
      <h1 id="arena-new-task" className="page-title">
        New task from your own work
      </h1>
      {projects === undefined || projects.length === 0 ? (
        <p>
          {failure !== undefined
            ? "Your projects could not be loaded. Reload the page to try again."
            : projects === undefined
              ? "Loading your projects…"
              : "A task starts from one of your projects, and there is none yet. Start a chat in a project first."}
        </p>
      ) : (
        <form ref={form} className="arena-form" onSubmit={save} noValidate>
          <fieldset>
            <legend>The work</legend>
            <div className="arena-pair">
              <label className="arena-field">
                <span>Project</span>
                <select value={projectId} onChange={(event) => setPicked(event.target.value)}>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="arena-field">
                <span>Start at</span>
                <input
                  type="text"
                  value={startAt}
                  {...mark("start_at")}
                  spellCheck={false}
                  onChange={(event) => setStartAt(event.target.value)}
                />
                <span className="arena-note">
                  A branch, tag or commit. HEAD is the latest commit.
                </span>
              </label>
            </div>
            {problemOf("start_at")}
            <label className="arena-field">
              <span>Title</span>
              <input
                type="text"
                maxLength={120}
                value={title}
                {...mark("title")}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            {problemOf("title")}
            <label className="arena-field">
              <span>In one sentence (optional)</span>
              <input
                type="text"
                maxLength={300}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </label>
            <label className="arena-field">
              <span>What to do</span>
              <textarea
                rows={8}
                value={instructions}
                {...mark("instructions")}
                onChange={(event) => setInstructions(event.target.value)}
              />
              <span className="arena-note">
                Every setup gets exactly this text, and nobody answers its questions.
              </span>
            </label>
            {problemOf("instructions")}
            <div className="arena-pair">
              <label className="arena-field">
                <span>Kind</span>
                <select
                  value={kind}
                  onChange={(event) => setKind(event.target.value as ArenaTaskKind)}
                >
                  {ARENA_TASK_KINDS.map((entry) => (
                    <option key={entry} value={entry}>
                      {KINDS[entry]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="arena-field">
                <span>Size</span>
                <select
                  value={tier}
                  onChange={(event) => setTier(event.target.value as ArenaTaskTier)}
                >
                  {ARENA_TASK_TIERS.map((entry) => (
                    <option key={entry} value={entry}>
                      {TIERS[entry]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="arena-field">
                <span>Time limit for a run</span>
                <select
                  value={minutes}
                  onChange={(event) => setMinutes(Number(event.target.value))}
                >
                  {TIME_LIMITS.map((entry) => (
                    <option key={entry} value={entry}>
                      {formatDuration(entry * 60_000)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </fieldset>

          <fieldset>
            <legend>How to judge it</legend>
            <label className="arena-option">
              <input
                type="radio"
                name="arena-judge"
                checked={judge === "command"}
                onChange={() => setJudge("command")}
              />
              <span>
                <strong>A command that must succeed</strong>
                <span className="arena-note">
                  It runs offline, with the programs installed on this machine. Nothing is
                  downloaded, so what it needs must be in the project.
                </span>
              </span>
            </label>
            {judge === "votes" ? null : (
              <div className="arena-under">
                <label className="arena-field">
                  <span>Command</span>
                  <input
                    type="text"
                    className="arena-code"
                    placeholder="node --test"
                    value={command}
                    {...mark("check_command")}
                    spellCheck={false}
                    autoCapitalize="off"
                    onChange={(event) => setCommand(event.target.value)}
                  />
                </label>
                {problemOf("check_command")}
                {hidden.map((file, index) => (
                  <div key={index} className="arena-item">
                    <label className="arena-field">
                      <span>Hidden file, path in the project</span>
                      <input
                        type="text"
                        className="arena-code"
                        placeholder="test/hidden.test.mjs"
                        value={file.path}
                        spellCheck={false}
                        autoCapitalize="off"
                        onChange={(event) => change(index, { path: event.target.value })}
                      />
                    </label>
                    <label className="arena-field">
                      <span>Content</span>
                      <textarea
                        rows={6}
                        className="arena-code"
                        value={file.content}
                        spellCheck={false}
                        onChange={(event) => change(index, { content: event.target.value })}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setHidden(hidden.filter((_, at) => at !== index))}
                    >
                      Remove this file
                    </button>
                  </div>
                ))}
                {problemOf("hidden_files")}
                <div className="arena-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={hidden.length >= 16}
                    onClick={() => setHidden([...hidden, { path: "", content: "" }])}
                  >
                    Add a hidden file
                  </button>
                  <span className="arena-note">
                    Optional. Added only for the check, so no setup can write to it.
                  </span>
                </div>
              </div>
            )}
            <label className="arena-option">
              <input
                type="radio"
                name="arena-judge"
                checked={judge === "votes"}
                onChange={() => setJudge("votes")}
              />
              <span>
                <strong>Only my own votes</strong>
                <span className="arena-note">
                  You see two results side by side, without names, and say which is better.
                </span>
              </span>
            </label>
          </fieldset>
          <ErrorText>{error}</ErrorText>
          <div className="arena-actions">
            <button type="submit" className="btn-primary" disabled={busy}>
              {busy ? "Saving…" : "Save task"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
