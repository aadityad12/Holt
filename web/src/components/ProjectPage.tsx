/**
 * One project: its chats, the separate copies with whether they hold work that is
 * only there, and its name and removal.
 */
import {
  PROJECT_NAME_LIMIT,
  type ProjectCopyDto,
  type ProjectDto,
  type SessionsResponse,
} from "@holt/shared";
import { useCallback, useEffect, useId, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import {
  fetchProjectCopies,
  isUnsavedRefusal,
  patchProjectName,
  postDeleteCopy,
  postRemoveProject,
} from "../api/projects.js";
import { canonicalItemKey, sessionWorkPath } from "../pick-helpers.js";
import { ProjectNotes } from "../context/ProjectNotes.js";
import { useProjects } from "../use-projects.js";
import { ItemRow } from "./ItemRow.js";
import { LoadError } from "./LoadError.js";
import { activeSessionsFirstWaiting, isUnderWay } from "./SessionRow.js";
import { SessionRows } from "./WorkSessionsList.js";

const ENDED_LIMIT = 10;
const COPY_STATES = {
  clean: "No unsaved work",
  unsaved: "Has unsaved work",
  unknown: "Could not be checked",
} as const;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiResponseError && error.detail ? error.detail : fallback;
}

/** Deletes at once what is safe to delete, and asks again about what would be lost. */
function useDelete(
  send: (confirmed: boolean) => Promise<void>,
  onDone: () => void,
  onUnauthorized: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState(false);
  const run = (confirmed: boolean): void => {
    setBusy(true);
    setError("");
    void send(confirmed).then(onDone, (failure: unknown) => {
      if (failure instanceof UnauthorizedError) return onUnauthorized();
      setBusy(false);
      setUnsaved(isUnsavedRefusal(failure));
      setError(messageOf(failure, "That did not work. Try again."));
    });
  };
  return { busy, error, unsaved, run, reset: () => (setUnsaved(false), setError("")) };
}

function ConfirmUnsaved({
  error,
  busy,
  label,
  onConfirm,
  onCancel,
}: {
  error: string;
  busy: boolean;
  label: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="group" aria-label="Confirm deletion">
      <p className="error-text" role="alert">
        {error}
      </p>
      <div className="cleanup-actions">
        <button type="button" className="btn-secondary" disabled={busy} onClick={onConfirm}>
          {label}
        </button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={onCancel}>
          Keep it
        </button>
      </div>
    </div>
  );
}

function CopyRow({
  projectId,
  copy,
  chat,
  onDeleted,
  onUnauthorized,
}: {
  projectId: string;
  copy: ProjectCopyDto;
  /** The newest chat that worked in it, when it is still listed. */
  chat: { title: string; to: string } | undefined;
  onDeleted: () => void;
  onUnauthorized: () => void;
}) {
  const { busy, error, unsaved, run, reset } = useDelete(
    (confirmed) => postDeleteCopy(projectId, copy.id, confirmed),
    onDeleted,
    onUnauthorized,
  );
  return (
    <ItemRow
      title={chat?.title ?? "Separate copy"}
      meta={
        <>
          <span className={copy.state === "clean" ? "meta-part" : "meta-part meta-alert"}>
            {COPY_STATES[copy.state]}
          </span>
          {copy.in_use ? <span className="meta-part">chat running</span> : null}
        </>
      }
    >
      <p>
        {copy.state === "unsaved"
          ? "It holds changes or commits that are not on GitHub. "
          : copy.state === "unknown"
            ? "Holt could not read this copy, so it may hold work that is only here. "
            : null}
        {copy.branch === null ? null : (
          <>
            Branch <code>{copy.branch}</code>.
          </>
        )}
      </p>
      {copy.dir === undefined ? null : (
        <p className="field-hint">
          Folder: <code>{copy.dir}</code>
        </p>
      )}
      {chat === undefined ? null : (
        <p className="cleanup-actions">
          <Link to={chat.to}>Open its chat</Link>
          <Link to={`${chat.to}?changes=`}>View changes</Link>
        </p>
      )}
      {copy.in_use ? (
        <p className="field-hint">Stop its chat before you delete this copy.</p>
      ) : unsaved ? (
        <ConfirmUnsaved
          error={error}
          busy={busy}
          label="Delete it and the unsaved work"
          onConfirm={() => run(true)}
          onCancel={reset}
        />
      ) : (
        <>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => run(false)}
          >
            {busy ? "Deleting…" : "Delete copy"}
          </button>
          {error === "" ? null : (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </ItemRow>
  );
}

function RenameProject({
  project,
  onRenamed,
  onUnauthorized,
}: {
  project: ProjectDto;
  onRenamed: (project: ProjectDto) => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="project-rename"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        void patchProjectName(project.id, name)
          .then(
            (renamed) => {
              setName(renamed.name);
              onRenamed(renamed);
            },
            (failure: unknown) => {
              if (failure instanceof UnauthorizedError) return onUnauthorized();
              setError(messageOf(failure, "The name could not be saved."));
            },
          )
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={id}>Name</label>
      <input
        id={id}
        className="text-field"
        value={name}
        maxLength={PROJECT_NAME_LIMIT}
        onChange={(event) => setName(event.target.value)}
      />
      <button
        type="submit"
        className="btn-secondary"
        disabled={busy || name.trim() === "" || name.trim() === project.name}
      >
        Save name
      </button>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function RemoveProject({
  project,
  running,
  onUnauthorized,
}: {
  project: ProjectDto;
  running: boolean;
  onUnauthorized: () => void;
}) {
  const navigate = useNavigate();
  const [files, setFiles] = useState(false);
  const { busy, error, unsaved, run, reset } = useDelete(
    (confirmed) =>
      postRemoveProject(project.id, {
        ...(files ? { delete_files: true as const } : {}),
        ...(confirmed ? { confirm_unsaved: true as const } : {}),
      }),
    () => navigate("/work"),
    onUnauthorized,
  );
  if (running) {
    return <p className="field-hint">Stop its running chats before you remove this project.</p>;
  }
  if (unsaved) {
    return (
      <ConfirmUnsaved
        error={error}
        busy={busy}
        label="Remove it and delete the unsaved work"
        onConfirm={() => run(true)}
        onCancel={reset}
      />
    );
  }
  return (
    <>
      <label className="project-remove-files">
        <input
          type="checkbox"
          checked={files}
          disabled={busy}
          onChange={(event) => setFiles(event.target.checked)}
        />
        Also delete its folder and separate copies
      </label>
      <p className="field-hint">
        {files
          ? "Holt asks again if they hold work that is not on GitHub."
          : "Its files stay on the box, and its chats stay in Work and History."}
      </p>
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => run(false)}>
        {busy ? "Removing…" : files ? "Remove project and files" : "Remove from the list"}
      </button>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function ProjectPage({
  projectId,
  sessions,
  titles,
  onUnauthorized,
}: {
  projectId: string;
  sessions: SessionsResponse | null;
  titles: ReadonlyMap<string, string>;
  onUnauthorized: () => void;
}) {
  const { projects, failed, put, retry } = useProjects(onUnauthorized);
  const [copies, setCopies] = useState<readonly ProjectCopyDto[] | null>(null);
  const [copiesFailed, setCopiesFailed] = useState(false);
  const project = projects?.find(({ id }) => id === projectId);
  const known = project !== undefined;

  const own = (sessions?.sessions ?? []).filter((session) => session.project?.id === projectId);
  const active = activeSessionsFirstWaiting(own);
  const allEnded = own.filter((session) => !isUnderWay(session));
  const ended = allEnded.slice(0, ENDED_LIMIT);

  const loadCopies = useCallback(
    (signal?: AbortSignal) => {
      void fetchProjectCopies(projectId, signal === undefined ? {} : { signal }).then(
        (loaded) => {
          if (signal?.aborted === true) return;
          setCopies(loaded);
          setCopiesFailed(false);
        },
        (error: unknown) => {
          if (signal?.aborted === true) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else setCopiesFailed(true);
        },
      );
    },
    [projectId, onUnauthorized],
  );
  // Again whenever a chat here starts or ends: that is when copies come and go.
  const running = active.map(({ id }) => id).join(" ");
  useEffect(() => {
    if (!known) return undefined;
    const abort = new AbortController();
    loadCopies(abort.signal);
    return () => abort.abort();
  }, [known, loadCopies, running]);

  if (project === undefined) {
    return (
      <section aria-labelledby="project-heading">
        <h1 id="project-heading" className="page-title">
          Project
        </h1>
        <div className="card">
          {projects === null && !failed ? (
            <p className="page-lead">Loading the project…</p>
          ) : failed ? (
            <LoadError message="Unable to load the project." onRetry={retry} />
          ) : (
            <p className="page-lead">
              This project is not on your list. Go back to <Link to="/work">Work</Link>.
            </p>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="project-page" aria-labelledby="project-heading">
      <div className="project-head">
        <div>
          <h1 id="project-heading" className="page-title">
            {project.name}
          </h1>
          <p className="page-lead">
            {project.repo === null ? (
              "Folder without a repository"
            ) : (
              <a
                href={`https://github.com/${project.repo}`}
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                {project.repo === project.name ? "Open on GitHub" : project.repo}
              </a>
            )}
          </p>
        </div>
        <Link to={`/new?project=${encodeURIComponent(project.id)}`} className="btn-primary">
          New chat
        </Link>
      </div>

      <div className="work-sessions">
        <section className="feed-section" aria-labelledby="project-chats">
          <h2 id="project-chats" className="feed-section-title">
            Chats
          </h2>
          {own.length === 0 ? (
            <div className="card">
              <p className="page-lead work-sessions-empty">
                {sessions === null ? "Loading chats…" : "No chats in this project yet."}
              </p>
            </div>
          ) : (
            <SessionRows sessions={[...active, ...ended]} titles={titles} showProject={false} />
          )}
          {allEnded.length > ended.length ? (
            <p className="work-sessions-history">
              <Link to="/history" className="feed-link">
                View history and transcripts
              </Link>
            </p>
          ) : null}
        </section>

        <ProjectNotes projectId={project.id} onUnauthorized={onUnauthorized} />

        {project.repo === null || (copies !== null && copies.length === 0) ? null : (
          <section className="feed-section" aria-labelledby="project-copies">
            <h2 id="project-copies" className="feed-section-title">
              Separate copies
            </h2>
            {copiesFailed ? (
              <LoadError
                message="Unable to check the separate copies."
                onRetry={() => loadCopies()}
              />
            ) : copies === null ? (
              <p className="field-hint" role="status">
                Checking for separate copies…
              </p>
            ) : (
              <>
                <p className="field-hint">
                  Made for chats that started while another one was running here. Holt never merges
                  them for you.
                </p>
                <div className="row-list">
                  {copies.map((copy) => {
                    const chat = own.find(({ id }) => id === copy.session_id);
                    return (
                      <CopyRow
                        key={copy.id}
                        projectId={project.id}
                        copy={copy}
                        chat={
                          chat === undefined
                            ? undefined
                            : {
                                title:
                                  chat.title ??
                                  titles.get(canonicalItemKey(chat.key ?? "")) ??
                                  chat.key ??
                                  "Chat",
                                to: sessionWorkPath(chat),
                              }
                        }
                        onDeleted={() => loadCopies()}
                        onUnauthorized={onUnauthorized}
                      />
                    );
                  })}
                </div>
              </>
            )}
          </section>
        )}

        <details className="card disclosure project-settings">
          <summary>
            <h2>Project settings</h2>
          </summary>
          <RenameProject project={project} onRenamed={put} onUnauthorized={onUnauthorized} />
          <p className="field-hint">
            Folder on the box: <code>{project.dir}</code>
          </p>
          <h3>Remove project</h3>
          <RemoveProject
            project={project}
            running={active.some((session) => session.paused == null)}
            onUnauthorized={onUnauthorized}
          />
        </details>
      </div>
    </section>
  );
}
