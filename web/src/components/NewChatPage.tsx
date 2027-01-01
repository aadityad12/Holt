import {
  CHAT_MAX_USER_MESSAGE_BYTES,
  chatEffortSchema,
  fullAccessProblem,
  isActiveSessionStatus,
  isInboxId,
  limitPermission,
  pullKeyParts,
  type ChatModelChoice,
  type ChatModelsResponse,
  type ChatPermission,
  type SessionDto,
} from "@holt/shared";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  ApiResponseError,
  fetchChatModels,
  postPull,
  postSession,
  UnauthorizedError,
} from "../api.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { AttachButton, AttachmentList, useAttachments } from "./AttachmentComposer.js";
import { Blockers, blockersOf } from "./Blockers.js";
import { canRest } from "./session-status.js";
import { useFitInput } from "../chat/fit-input.js";
import { isSendKey } from "../chat/send-key.js";
import { ModelPicker } from "./ModelPicker.js";
import { PermissionPicker } from "./PermissionPicker.js";
import { ProjectChoice } from "./ProjectChoice.js";
import { readDraft, writeDraft } from "../new-chat-draft.js";
import { useMediaQuery } from "../use-media-query.js";
import { UsesNotes } from "../context/UsesNotes.js";
import { useProjects, type ProjectsState } from "../use-projects.js";
import { fileOf, handoffOf, toFile } from "../pulls/handoff.js";
import { keepIssue } from "../scout/layout.js";
import { LoadError } from "./LoadError.js";

/** The style sheet keeps it lower on a small screen. */
const MESSAGE_MAX_PX = 480;
const LAST_PROJECT = "holt-last-project";

function lastProject(): string | null {
  try {
    return window.localStorage.getItem(LAST_PROJECT);
  } catch {
    return null;
  }
}

function rememberProject(id: string | null): void {
  try {
    if (id === null) window.localStorage.removeItem(LAST_PROJECT);
    else window.localStorage.setItem(LAST_PROJECT, id);
  } catch {
    // Private browsing: it is only a convenience.
  }
}

function choiceOfState(value: unknown): ChatModelChoice | null {
  if (typeof value !== "object" || value === null) return null;
  const { provider, model, effort } = value as Record<string, unknown>;
  if (typeof provider !== "string" || typeof model !== "string") return null;
  const parsed =
    effort === undefined || effort === null ? null : chatEffortSchema.safeParse(effort);
  if (parsed !== null && !parsed.success) return null;
  return { provider, model, effort: parsed === null ? null : parsed.data };
}

export function NewChatPage({
  catalog,
  onCatalogRefresh,
  projectsState,
  sessions = [],
  maxSessions = Infinity,
  onPreference,
  onStarted,
  onUnauthorized,
  repoOnly = false,
  children,
}: {
  catalog: ChatModelsResponse | null;
  onCatalogRefresh?: (value: ChatModelsResponse) => void;
  projectsState?: ProjectsState;
  sessions?: readonly SessionDto[];
  /** How many may be active at the same time. */
  maxSessions?: number | undefined;
  onPreference: (choice: ChatModelChoice) => void;
  onStarted: () => Promise<void>;
  onUnauthorized: () => void;
  /** In Scout, where every chat works in a repository. */
  repoOnly?: boolean;
  /** Shown below the message. */
  children?: ReactNode;
}) {
  const location = useLocation();
  const navState = location.state as {
    prefillMessage?: unknown;
    prefillNote?: unknown;
    modelChoice?: unknown;
    inboxItemId?: unknown;
    pull?: unknown;
    newProject?: unknown;
    issue?: unknown;
  } | null;
  /** What the chat is about, shown beside it. */
  const [issue] = useState(() => (typeof navState?.issue === "string" ? navState.issue : null));
  /** The pull request the chat is for, with what was written on it as a file. */
  const [pull] = useState(() => handoffOf(navState?.pull));
  const inboxItemId = useRef<string | undefined>(
    isInboxId(navState?.inboxItemId) ? navState.inboxItemId : undefined,
  );
  // What was fetched here, and the catalog it was fetched over: a newer one from above wins.
  const [fetched, setFetched] = useState<{
    over: ChatModelsResponse | null;
    value: ChatModelsResponse;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const [modelsError, setModelsError] = useState("");
  const [modelsAttempt, setModelsAttempt] = useState(0);
  // A message that comes from an Inbox item is not the draft, and leaves the draft as it is.
  const [prefill] = useState(() =>
    typeof navState?.prefillMessage === "string" ? navState.prefillMessage : null,
  );
  const [prefillNote] = useState(() =>
    typeof navState?.prefillNote === "string" && navState.prefillNote !== ""
      ? navState.prefillNote
      : null,
  );
  const [selected, setSelected] = useState<ChatModelChoice | null>(() =>
    choiceOfState(navState?.modelChoice),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** What the server said is in the way. */
  const [blockers, setBlockers] = useState<readonly SessionDto[]>([]);
  /** Stopped here, whatever the list still says. */
  const [stopped, setStopped] = useState<readonly string[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  // As `isSendKey`: by touch, Enter is a new line.
  const touch = useMediaQuery("(pointer: coarse)");
  const request = useRef<{ id: string; key: string } | null>(null);
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const {
    projects: allProjects,
    failed: projectsFailed,
    put,
    retry: retryProjects,
  } = useProjects(onUnauthorized, projectsState);
  const projects =
    repoOnly && allProjects !== null
      ? allProjects.filter(({ repo }) => repo !== null)
      : allProjects;
  const [projectId, setProjectId] = useState(
    // What comes from elsewhere is about no project unless its link names one.
    () => search.get("project") ?? (prefill === null ? lastProject() : null),
  );
  // Asked for by the link that led here.
  const [openAdding] = useState(() => navState?.newProject === true);
  const [adding, setAdding] = useState(openAdding);
  const project = projects?.find(({ id }) => id === projectId);
  /** What a chat may do depends on its repository, which is still to be chosen. */
  const unchosen = repoOnly && project === undefined;
  // Each project keeps its own draft, and so does a chat without one.
  const place =
    (projects === null && !projectsFailed ? projectId : project?.id) ?? (repoOnly ? "scout" : "");
  const [message, setMessage] = useState(() => prefill ?? readDraft(place));
  const typed = useRef(false);
  const shownPlace = useRef(place);
  useLayoutEffect(() => {
    if (shownPlace.current === place) return;
    const from = shownPlace.current;
    shownPlace.current = place;
    setError("");
    setBlockers([]);
    if (prefill !== null) return;
    const kept = readDraft(place);
    if (typed.current && kept === "") {
      // Written before its project was chosen: it goes along.
      writeDraft(from, "");
      writeDraft(place, message);
    } else {
      typed.current = false;
      setMessage(kept);
    }
    // Only when the place changes, not with each letter.
  }, [place]);
  const box = useFitInput(input, message, MESSAGE_MAX_PX);
  const active = sessions.filter(
    ({ id, status }) => isActiveSessionStatus(status) && !stopped.includes(id),
  );
  /** Those that take every place there is, when none of them can make room by resting. */
  const taking = (found: SessionDto[], places: number): SessionDto[] =>
    found.length - found.filter(canRest).length < places ? [] : found;
  const inFolder =
    project?.repo === null ? active.filter((session) => session.project?.id === project.id) : [];
  const folderTaken = taking(inFolder, 1);
  const inTheWay = folderTaken.length > 0 ? folderTaken : taking(active, maxSessions);
  // The owner's choice holds for the project it was made in, and is not kept anywhere.
  const [chosenLevel, setChosenLevel] = useState<{ in?: string; level: ChatPermission }>();
  // The owner's own pull request is like a pick: they chose to work on it, whoever's project it is.
  const forPull =
    pull !== null &&
    project?.repo != null &&
    pullKeyParts(pull.key)?.repo.toLowerCase() === project.repo.toLowerCase();
  const startsAt =
    project === undefined
      ? "full"
      : forPull
        ? limitPermission(pull.level ?? "read", { mode: project.chat_mode ?? "own" })
        : (project.default_permission ?? "read");
  const permission =
    chosenLevel !== undefined && chosenLevel.in === project?.id ? chosenLevel.level : startsAt;
  const mode = project === undefined ? "draft" : project.chat_mode;
  const fullProblem =
    mode == null
      ? "Not available: Holt does not know the rules of this project yet."
      : fullAccessProblem({ mode });
  const [withoutNotes, setWithoutNotes] = useState(false);
  const attachments = useAttachments({ disabled: busy, onUnauthorized });

  const { addFiles } = attachments;
  useEffect(() => {
    const file = pull === null ? undefined : fileOf(pull);
    if (file === undefined) return undefined;
    const timer = setTimeout(() => addFiles([toFile(file)]));
    return () => clearTimeout(timer);
    // Once: the owner may take the file off again.
  }, []);
  useEffect(() => {
    // Otherwise the name of the new project has the focus.
    if (!openAdding) input.current?.focus();
  }, [openAdding]);
  // It holds once: not again after a reload, or on coming back.
  useEffect(() => {
    if (navState?.newProject === undefined) return;
    navigate(location, { replace: true, state: { ...navState, newProject: undefined } });
  }, [location, navState, navigate]);
  useEffect(() => {
    // A retry asks the server even when there is a catalog from above.
    if (catalog !== null && modelsAttempt === 0) return;
    const abort = new AbortController();
    void fetchChatModels({ signal: abort.signal }).then(
      (value) => {
        if (abort.signal.aborted) return;
        setFetched({ over: catalog, value });
        onCatalogRefresh?.(value);
        if (catalog !== null || onCatalogRefresh) setModelsAttempt(0);
        setChecking(false);
      },
      (failure: unknown) => {
        if (abort.signal.aborted) return;
        setChecking(false);
        if (failure instanceof UnauthorizedError) onUnauthorized();
        else setModelsError("Unable to load chat models.");
      },
    );
    return () => abort.abort();
  }, [catalog, onUnauthorized, modelsAttempt, onCatalogRefresh]);

  const available = fetched !== null && fetched.over === catalog ? fetched.value : catalog;
  const rawProviders = available?.providers ?? [];
  const providers =
    mode === "own"
      ? rawProviders.map((group) =>
          group.kind === "codex" || group.provider === "codex"
            ? {
                ...group,
                unavailable:
                  group.unavailable ?? "Codex cannot run in an own-repository read-only chat.",
              }
            : group,
        )
      : rawProviders;
  const first = providers.find((group) => group.unavailable === undefined);
  const saved = selected ?? available?.last_choice;
  const choice = providers.some(
    (group) => group.provider === saved?.provider && group.unavailable === undefined,
  )
    ? saved
    : first === undefined
      ? null
      : {
          provider: first.provider,
          model: first.default_model,
          effort: first.default_effort,
        };

  const fullShown =
    choice != null &&
    !adding &&
    !unchosen &&
    permission === "full" &&
    fullProblem === undefined &&
    (projects !== null || projectsFailed);
  const retryModels = () => {
    setModelsError("");
    setChecking(true);
    setModelsAttempt((value) => value + 1);
  };

  /** What comes from elsewhere is no draft: on the way back it is still as the owner left it. */
  const keepHandOver = () => {
    if (prefill === null) return;
    navigate(
      { ...location, search: project === undefined ? "" : `?project=${project.id}` },
      { replace: true, state: { ...navState, prefillMessage: message } },
    );
  };
  const canSubmit =
    !busy &&
    choice != null &&
    // Not before it is known whether the project last used is still there.
    (projects !== null || projectsFailed) &&
    !adding &&
    !unchosen &&
    inTheWay.length === 0 &&
    !attachments.hasFailed &&
    (message.trim() !== "" || attachments.items.length > 0);

  return (
    <section className="new-chat" aria-labelledby="new-chat-heading">
      <h1 id="new-chat-heading" className="page-title">
        New chat
      </h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit || choice == null) return;
          if (new TextEncoder().encode(message).length > CHAT_MAX_USER_MESSAGE_BYTES) {
            setError("Your message is too long.");
            return;
          }
          setBusy(true);
          setError("");
          setBlockers([]);
          void (async () => {
            const uploaded = await attachments.waitForUploads();
            if (!uploaded.ok) {
              setBusy(false);
              setError(uploaded.reason);
              return;
            }
            if (message.trim() === "" && uploaded.ids.length === 0) {
              setBusy(false);
              return;
            }
            // Keep the same request_id across retries when attachments are already uploaded so
            // editing message text or permission after a start_failed does not trigger HTTP 409.
            const requestKey =
              uploaded.ids.length > 0
                ? `att:${uploaded.ids.join(",")}`
                : `${message}\0${project?.id ?? ""}\0${permission}\0${withoutNotes}`;
            if (request.current?.key !== requestKey) {
              request.current = { id: crypto.randomUUID(), key: requestKey };
            }
            try {
              const { session } = await postSession({
                source: "general",
                request_id: request.current.id,
                ...choice,
                effort: choice.effort ?? null,
                message,
                permission,
                ...(forPull && pull.title !== undefined ? { title: pull.title } : {}),
                ...(forPull && pull.review !== undefined ? { review: pull.review } : {}),
                ...(withoutNotes ? { use_notes: false } : {}),
                ...(uploaded.ids.length > 0 ? { attachment_ids: uploaded.ids } : {}),
                ...(project === undefined ? {} : { project_id: project.id }),
              });
              if (inboxItemId.current !== undefined) {
                const { patchInboxItem } = await import("../api/inbox.js");
                await patchInboxItem(
                  inboxItemId.current,
                  { status: "done", chat_session_id: session.id },
                  { onUnauthorized },
                ).catch(() => undefined);
              }
              if (issue !== null) keepIssue(session.id, issue);
              // A review is not the chat the work on it goes on in.
              if (pull !== null && pull.review === undefined) {
                await postPull(
                  "/chats",
                  { key: pull.key, session_id: session.id },
                  { onUnauthorized },
                ).catch(() => undefined);
              }
              // Unless another message was begun meanwhile, on this page opened again.
              if (prefill === null && readDraft(place) === message) writeDraft(place, "");
              void onStarted();
              navigate(sessionWorkPath(session));
            } catch (failure: unknown) {
              if (failure instanceof UnauthorizedError) onUnauthorized();
              else {
                setBusy(false);
                setBlockers(blockersOf(failure));
                setError(
                  failure instanceof ApiResponseError && failure.detail
                    ? failure.detail
                    : "Unable to start the chat. Try sending again.",
                );
                input.current?.focus();
              }
            }
          })();
        }}
      >
        <ProjectChoice
          projects={projectsFailed ? (projects ?? []) : projects}
          chosen={project}
          sessions={sessions}
          disabled={busy}
          adding={adding}
          repoOnly={repoOnly}
          onAdding={setAdding}
          onChoose={(id) => {
            setProjectId(id);
            rememberProject(id);
          }}
          onAdded={(added) => {
            put(added);
            setProjectId(added.id);
            rememberProject(added.id);
            setAdding(false);
            input.current?.focus();
          }}
          onUnauthorized={onUnauthorized}
        />
        <div
          className="chat-composer-box new-chat-composer"
          data-drag-over={attachments.dragOver ? "true" : undefined}
          onDragEnter={attachments.onDragEnter}
          onDragOver={attachments.onDragOver}
          onDragLeave={attachments.onDragLeave}
          onDrop={attachments.onDrop}
        >
          <AttachmentList
            items={attachments.items}
            limitNote={attachments.limitNote}
            disabled={busy}
            onRemove={attachments.remove}
          />
          <label className="visually-hidden" htmlFor="new-chat-message">
            Message
          </label>
          <textarea
            id="new-chat-message"
            ref={box}
            className="chat-input"
            placeholder={
              repoOnly
                ? "Ask about the code, or say what to work on"
                : "Ask a question or describe some work"
            }
            rows={3}
            aria-describedby={touch ? undefined : "new-chat-keys"}
            value={message}
            readOnly={busy}
            onChange={(event) => {
              typed.current = true;
              setMessage(event.target.value);
              if (prefill === null) writeDraft(place, event.target.value);
            }}
            onKeyDown={(event) => {
              if (!isSendKey(event)) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
            onPaste={attachments.onPaste}
          />
          <div className="chat-composer-bar">
            <AttachButton disabled={busy} onFiles={attachments.addFiles} />
            {choice == null ? null : (
              <ModelPicker
                providers={providers}
                choice={choice}
                disabled={busy}
                placement="down"
                onSelect={(next) => {
                  setSelected(next);
                  onPreference(next);
                }}
              />
            )}
            {(projects === null && !projectsFailed) || unchosen ? null : (
              <PermissionPicker
                level={permission}
                mode={mode ?? "draft"}
                fullProblem={fullProblem}
                disabled={busy}
                placement="down"
                onSelect={(level) =>
                  setChosenLevel({ ...(project === undefined ? {} : { in: project.id }), level })
                }
              />
            )}
            <button
              className="btn-primary new-chat-send"
              type="submit"
              disabled={!canSubmit}
              aria-describedby={fullShown ? "new-chat-full" : undefined}
            >
              {busy ? (attachments.hasUploading ? "Uploading…" : "Starting…") : "Send"}
            </button>
          </div>
        </div>
        {unchosen || (projects === null && !projectsFailed) ? null : (
          <UsesNotes
            project={project}
            leftOut={withoutNotes}
            disabled={busy}
            onLeaveOut={setWithoutNotes}
            onOpen={keepHandOver}
            onUnauthorized={onUnauthorized}
          />
        )}
        {prefillNote === null ? null : <p className="field-hint">{prefillNote}</p>}
        {fullShown ? (
          <p id="new-chat-full" className="new-chat-full">
            Full access: scripts can run and go online without asking.
          </p>
        ) : null}
        {touch ? null : (
          <p id="new-chat-keys" className="new-chat-keys">
            Enter to send · Shift+Enter for a new line
          </p>
        )}
        {forPull && pull.review !== undefined ? (
          <p className="field-hint">
            The chat works in a copy of the project with the code of this pull request. Nothing is
            posted to GitHub.
          </p>
        ) : project?.repo != null && !forPull && startsAt === "read" && permission === "read" ? (
          <p className="field-hint">
            {project.repo} is not known to be your own repository, so its chats start at Read only.
          </p>
        ) : null}
        {busy && project !== undefined && !attachments.hasUploading ? (
          <p className="field-hint" role="status">
            Preparing the project folder. This can take a few minutes the first time.
          </p>
        ) : null}
        {available === null && modelsError === "" ? <p role="status">Loading models…</p> : null}
        {available !== null && first === undefined && modelsError === "" ? (
          <div className="new-chat-unavailable">
            <div role="status">
              {providers.length === 0 ? (
                <p>
                  Chat is not set up. Add a Claude, Codex or Gemini provider that supports chat to
                  Holt’s config file (usually <code>/etc/holt/config.toml</code>), then restart
                  Holt.
                </p>
              ) : (
                providers.map((group) => (
                  <p key={group.provider}>
                    {group.label}: {group.unavailable}
                  </p>
                ))
              )}
            </div>
            <button
              type="button"
              className="btn-secondary"
              disabled={checking}
              onClick={retryModels}
            >
              {checking ? "Checking…" : "Try again"}
            </button>
          </div>
        ) : null}
        {inTheWay.length > 0 && blockers.length === 0 ? (
          <p className="field-hint" role="status">
            {folderTaken.length > 0
              ? "This folder has one chat at a time. Go on in that one, or stop it to start another."
              : `Every place is taken: ${inTheWay.length} are active. Stop one to start another.`}
          </p>
        ) : null}
        {error !== "" ? (
          <p className="error-text" role="alert">
            {error}
          </p>
        ) : modelsError !== "" ? (
          <LoadError message={modelsError} onRetry={retryModels} />
        ) : projectsFailed ? (
          <LoadError
            message={
              repoOnly
                ? "Unable to load your projects."
                : "Unable to load your projects. This chat will start without one."
            }
            onRetry={retryProjects}
          />
        ) : null}
        {inTheWay.length > 0 || blockers.length > 0 ? (
          <Blockers
            sessions={inTheWay.length > 0 ? inTheWay : blockers}
            action={inTheWay.length > 0 ? "Stop" : "Stop and send"}
            onOpen={keepHandOver}
            onStopped={(id) => {
              void onStarted();
              flushSync(() => setStopped((ids) => [...ids, id]));
              if (inTheWay.length === 0) input.current?.form?.requestSubmit();
            }}
            onUnauthorized={onUnauthorized}
          />
        ) : null}
      </form>
      {children}
    </section>
  );
}
