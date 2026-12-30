import {
  createProjectRequestSchema,
  isActiveSessionStatus,
  isProjectRepo,
  PROJECT_NAME_LIMIT,
  type ProjectDto,
  type SessionDto,
} from "@holt/shared";
import { useEffect, useId, useRef, useState } from "react";
import { ApiResponseError, postProject, UnauthorizedError } from "../api.js";

const NEW = "new";

/** `owner/repo` from what was typed or pasted, such as the address of its GitHub page. */
export function repoFromText(text: string): string | null {
  const repo = text
    .trim()
    .replace(
      /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i,
      "",
    )
    .replace(/[?#].*$/, "")
    .split("/")
    .slice(0, 2)
    .join("/")
    .replace(/\.git$/i, "");
  return isProjectRepo(repo) ? repo : null;
}

/** Adds a project, in the place where one is chosen. */
function NewProject({
  repoOnly,
  onAdded,
  onCancel,
  onUnauthorized,
}: {
  repoOnly: boolean;
  onAdded: (project: ProjectDto) => void;
  onCancel: () => void;
  onUnauthorized: () => void;
}) {
  const ids = useId();
  const [empty, setEmpty] = useState(false);
  // Each kind keeps what was typed for it.
  const [repoText, setRepoText] = useState("");
  const [nameText, setNameText] = useState("");
  const text = empty ? nameText : repoText;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const add = (): void => {
    const repo = repoFromText(text);
    if (!empty && repo === null) {
      setError("Enter it as owner/name, or paste its GitHub address.");
      return;
    }
    const body = createProjectRequestSchema.safeParse(empty ? { name: text } : { repo });
    if (!body.success) {
      setError(`Enter a name of up to ${PROJECT_NAME_LIMIT} characters.`);
      return;
    }
    setBusy(true);
    setError("");
    void postProject(body.data).then(onAdded, (failure: unknown) => {
      if (failure instanceof UnauthorizedError) return onUnauthorized();
      setBusy(false);
      setError(
        failure instanceof ApiResponseError && failure.detail
          ? failure.detail
          : "Unable to add the project. Try again.",
      );
    });
  };

  return (
    // Its own form would sit inside the one of the message.
    <div className="card new-project" role="group" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`}>{repoOnly ? "Clone a repository" : "New project"}</h2>
      {repoOnly ? null : (
        <div className="new-project-kinds">
          {(
            [
              [false, "GitHub repository"],
              [true, "Empty folder"],
            ] as const
          ).map(([value, label]) => (
            <label key={label}>
              <input
                type="radio"
                name={`${ids}-kind`}
                checked={empty === value}
                disabled={busy}
                onChange={() => {
                  setEmpty(value);
                  setError("");
                }}
              />
              {label}
            </label>
          ))}
        </div>
      )}
      <label htmlFor={`${ids}-text`}>{empty ? "Name" : "Repository"}</label>
      <input
        id={`${ids}-text`}
        ref={input}
        className="text-field"
        value={text}
        placeholder={empty ? "" : "owner/name"}
        readOnly={busy}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-describedby={`${ids}-hint`}
        onChange={(event) => {
          (empty ? setNameText : setRepoText)(event.target.value);
          setError("");
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (!busy && text.trim() !== "") add();
          } else if (event.key === "Escape" && !busy) {
            onCancel();
          }
        }}
      />
      <p id={`${ids}-hint`} className="field-hint" role={busy ? "status" : undefined}>
        {busy
          ? empty
            ? "Making the folder…"
            : "Downloading the repository. A large one can take a few minutes."
          : empty
            ? "Holds one running chat at a time."
            : "Public repositories only."}
      </p>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="cleanup-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy || text.trim() === ""}
          onClick={add}
        >
          {busy ? "Adding…" : repoOnly ? "Clone" : "Add project"}
        </button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Which project a new chat works in, with "New project" in the same place. In Scout
 * (`repoOnly`) it is always a repository. */
export function ProjectChoice({
  projects,
  chosen,
  sessions,
  disabled,
  adding,
  repoOnly = false,
  onAdding,
  onChoose,
  onAdded,
  onUnauthorized,
}: {
  projects: readonly ProjectDto[] | null;
  chosen: ProjectDto | undefined;
  sessions: readonly SessionDto[];
  disabled: boolean;
  adding: boolean;
  repoOnly?: boolean;
  onAdding: (adding: boolean) => void;
  onChoose: (id: string | null) => void;
  onAdded: (project: ProjectDto) => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const select = useRef<HTMLSelectElement>(null);
  const busy =
    chosen !== undefined &&
    sessions.some(
      (session) =>
        session.project?.id === chosen.id &&
        session.separate_copy !== true &&
        isActiveSessionStatus(session.status),
    );
  return (
    <div className="project-choice">
      <div className="project-choice-line">
        <label htmlFor={id}>{repoOnly ? "Repository" : "Project"}</label>
        <select
          id={id}
          ref={select}
          className="text-field"
          value={adding ? NEW : (chosen?.id ?? "")}
          disabled={disabled || projects === null}
          onChange={(event) => {
            const { value } = event.target;
            onAdding(value === NEW);
            if (value !== NEW) onChoose(value === "" ? null : value);
          }}
        >
          {projects === null ? (
            <option value="">Loading…</option>
          ) : (
            <>
              <option value="">{repoOnly ? "Choose a repository" : "No project"}</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {repoOnly ? project.repo : project.name}
                </option>
              ))}
              <option value={NEW}>{repoOnly ? "Clone a repository…" : "New project…"}</option>
            </>
          )}
        </select>
      </div>
      {adding ? (
        <NewProject
          repoOnly={repoOnly}
          onAdded={onAdded}
          onCancel={() => {
            onAdding(false);
            select.current?.focus();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : !busy ? null : (
        <p className="field-hint">
          {chosen.repo === null
            ? "A chat is running in this project. Stop it before you start another here."
            : "A chat is running in this project, so this one will work in a separate copy."}
        </p>
      )}
    </div>
  );
}
