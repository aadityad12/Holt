import type {
  ChatModelChoice,
  ChatModelsResponse,
  DevicesResponseDto,
  ProjectDto,
  ProviderStatusDto,
  SetupStatusDto,
} from "@holt/shared";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ApiResponseError,
  fetchChatModels,
  fetchDevices,
  fetchProviders,
  fetchSetup,
  postProject,
  postSession,
  putSetup,
  UnauthorizedError,
} from "../api.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { CopyLine, PairDevicePanel } from "./PairDevicePanel.js";
import { repoFromText } from "./ProjectChoice.js";
import { AGENT_SHELL, needsSignIn, ProviderRow, withProvider } from "./ProvidersPage.js";
import "../styles/setup.css";

const FIRST_REPO = "sindresorhus/ky";
const FIRST_TASK =
  "Explain how this project is laid out and name three files to read first. Do not change anything.";

/** The model last chosen, or the first that can work in the project. */
function choiceFor(models: ChatModelsResponse, project: ProjectDto): ChatModelChoice | undefined {
  const usable = models.providers.filter(
    ({ kind, provider, unavailable }) =>
      unavailable === undefined &&
      // As in New chat: Codex does not run where the owner writes the code.
      !(project.chat_mode === "own" && (kind === "codex" || provider === "codex")),
  );
  const last = models.last_choice;
  if (last !== null && usable.some(({ provider }) => provider === last.provider)) return last;
  const [first] = usable;
  return (
    first && { provider: first.provider, model: first.default_model, effort: first.default_effort }
  );
}

function Step({
  number,
  title,
  done,
  children,
}: {
  number: number;
  title: string;
  done: boolean;
  children: ReactNode;
}) {
  return (
    <li className="setup-step" data-done={done}>
      <span className="setup-mark" aria-hidden="true">
        {done ? "✓" : number}
      </span>
      <div className="setup-step-body">
        <h3>
          {title}
          {done ? <span className="visually-hidden"> (done)</span> : null}
        </h3>
        {done ? null : children}
      </div>
    </li>
  );
}

/** Starts a chat that only reads, in a small public repository. */
function FirstTask({
  startedId,
  onStarted,
  onUnauthorized,
}: {
  /** The chat this made before, which has not answered yet. */
  startedId: string | null;
  onStarted: () => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const navigate = useNavigate();
  const [repoText, setRepoText] = useState(FIRST_REPO);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  /** The same start again after a failure must not make a second chat. */
  const request = useRef<{ key: string; id: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const start = async (): Promise<void> => {
    const repo = repoFromText(repoText);
    if (repo === null) {
      setError("Enter it as owner/name, or paste its GitHub address.");
      return;
    }
    setError("");
    setBusy("Cloning the repository…");
    try {
      const project = await postProject({ repo });
      const choice = choiceFor(await fetchChatModels(), project);
      // The owner went on to something else: do not start work behind their back.
      if (!mounted.current) return;
      if (choice === undefined) {
        setBusy("");
        setError("No provider can work in this repository yet. Connect one first.");
        return;
      }
      setBusy("Starting the chat…");
      const key = JSON.stringify([project.id, choice]);
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
      const { session } = await postSession({
        source: "general",
        request_id: request.current.id,
        provider: choice.provider,
        model: choice.model,
        effort: choice.effort ?? null,
        message: FIRST_TASK,
        project_id: project.id,
        permission: "read",
      });
      // Only a shortcut back to the chat, so the chat does not wait for it.
      void putSetup({ first_task_session_id: session.id }).catch(() => undefined);
      onStarted();
      if (mounted.current) navigate(sessionWorkPath(session));
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) return onUnauthorized();
      setBusy("");
      setError(
        failure instanceof ApiResponseError && failure.detail
          ? failure.detail
          : "Unable to start the task. Try again.",
      );
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy === "") void start();
      }}
    >
      <p id={`${id}-note`}>
        Holt clones a small public repository and explains how it is laid out. Read-only mode blocks
        edits.
      </p>
      <div className="setup-task">
        <label className="visually-hidden" htmlFor={id}>
          Repository
        </label>
        <input
          id={id}
          className="text-field"
          value={repoText}
          readOnly={busy !== ""}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby={`${id}-note`}
          onChange={(event) => {
            setRepoText(event.target.value);
            setError("");
          }}
        />
        <button
          type="submit"
          className="btn-secondary"
          disabled={busy !== "" || repoText.trim() === ""}
        >
          Start read-only task
        </button>
      </div>
      {busy !== "" ? (
        <p role="status">{busy}</p>
      ) : error !== "" ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : startedId !== null ? (
        <p>
          <Link className="setup-link" to={sessionWorkPath({ id: startedId, kind: "chat" })}>
            Open the task you started
          </Link>
        </p>
      ) : null}
    </form>
  );
}

/** The QR code, once asked for. */
function PairPhone({
  onPaired,
  onUnauthorized,
}: {
  onPaired: () => void;
  onUnauthorized: () => void;
}) {
  const [devices, setDevices] = useState<DevicesResponseDto | null>(null);
  const [state, setState] = useState<"closed" | "loading" | "failed">("closed");

  if (devices !== null) {
    return (
      <PairDevicePanel
        publicOrigin={devices.public_origin}
        tailscaleLogin={devices.tailscale_login}
        canPairBrowsers={devices.can_pair_browsers}
        onPaired={onPaired}
        onUnauthorized={onUnauthorized}
        onClose={() => setDevices(null)}
      />
    );
  }
  const open = (): void => {
    setState("loading");
    void fetchDevices().then(
      (found) => {
        setDevices(found);
        setState("closed");
      },
      (error: unknown) => {
        if (error instanceof UnauthorizedError) onUnauthorized();
        else setState("failed");
      },
    );
  };
  return (
    <>
      <p>Open Holt on your phone to answer agents and approve work from anywhere.</p>
      <button type="button" className="btn-secondary" disabled={state === "loading"} onClick={open}>
        Show QR code
      </button>
      {state === "failed" ? (
        <p className="error-text" role="alert">
          Unable to load the devices. Try again.
        </p>
      ) : null}
    </>
  );
}

/**
 * What is left of setting Holt up, below the message of a new chat until it is done or dismissed.
 * It is only a help, so it stays away when its state cannot be read.
 */
export function SetupChecklist({
  onProvidersChanged,
  onStarted,
  onUnauthorized,
}: {
  onProvidersChanged?: () => void;
  onStarted?: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const heading = useId();
  const [setup, setSetup] = useState<SetupStatusDto | null>(null);
  /** undefined while they load, null when they could not be. */
  const [providers, setProviders] = useState<readonly ProviderStatusDto[] | null>();
  const [attempt, setAttempt] = useState(0);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    const refused = (failure: unknown): void => {
      if (!signal.aborted && failure instanceof UnauthorizedError) onUnauthorized();
    };
    void fetchSetup({ signal }).then((found) => {
      if (signal.aborted) return;
      setSetup(found);
      // Most of the time setup is over, and there is nothing to ask the providers for.
      if (found.dismissed) return;
      void fetchProviders({ signal }).then(
        (body) => {
          if (!signal.aborted) setProviders(body.providers);
        },
        (failure: unknown) => {
          if (!signal.aborted) setProviders((known) => known ?? null);
          refused(failure);
        },
      );
    }, refused);
    return () => abort.abort();
  }, [attempt, onUnauthorized]);

  if (setup === null || setup.dismissed || providers === undefined) return null;
  const ready = providers?.some(({ state }) => state === "ready") === true;
  const done = [ready, setup.has_completed_chat, setup.has_paired_second_device];
  const count = done.filter(Boolean).length;
  // Providers that could not be read are no reason to show it once the rest is done.
  if (count === 3 || (providers === null && count === 2)) return null;
  const unknown = providers === null || providers.every(({ state }) => state === "unknown");

  const signIn = providers?.some(({ state }) => needsSignIn(state)) === true;

  const dismiss = async (): Promise<void> => {
    setDismissing(true);
    setError("");
    try {
      setSetup(await putSetup({ dismissed: true }));
    } catch (failure: unknown) {
      if (failure instanceof UnauthorizedError) return onUnauthorized();
      setDismissing(false);
      setError("Unable to dismiss this. Try again.");
    }
  };

  const { optional } = setup;
  return (
    <section className="card setup-checklist" aria-labelledby={heading}>
      <div className="setup-head">
        <h2 id={heading}>Finish setting up</h2>
        <span className="setup-count">{count} of 3</span>
        <button
          type="button"
          className="btn-quiet"
          disabled={dismissing}
          onClick={() => void dismiss()}
        >
          Dismiss
        </button>
      </div>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <ol className="setup-steps">
        <Step number={1} title="Connect a provider" done={ready}>
          {providers?.length === 0 ? (
            <p>
              No chat provider is set up. Add one to Holt’s config file (usually{" "}
              <code>/etc/holt/config.toml</code>), then restart Holt.
            </p>
          ) : (
            <>
              <p>
                {unknown
                  ? "Holt could not tell whether a provider is signed in. Check one, or just try a chat."
                  : signIn
                    ? "One is enough. On the host, open a shell as the agent, sign in, then check here:"
                    : "None of these can be used yet. One is enough."}
              </p>
              {signIn ? <CopyLine text={AGENT_SHELL} what="shell command" /> : null}
              {providers === null ? null : (
                <ul className="provider-list" aria-label="Providers">
                  {providers.map((provider) => (
                    <ProviderRow
                      key={provider.provider}
                      provider={provider}
                      brief
                      onChecked={(next) => {
                        setProviders((list) => withProvider(list ?? [], next));
                        onProvidersChanged?.();
                      }}
                      onUnauthorized={onUnauthorized}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
          <p>
            <Link to="/providers" className="setup-link">
              All providers
            </Link>
          </p>
        </Step>
        <Step number={2} title="Try a read-only task" done={setup.has_completed_chat}>
          <FirstTask
            startedId={setup.first_task_session_id}
            onStarted={() => void onStarted?.()}
            onUnauthorized={onUnauthorized}
          />
        </Step>
        <Step number={3} title="Pair your phone" done={setup.has_paired_second_device}>
          <PairPhone
            onPaired={() => setAttempt((value) => value + 1)}
            onUnauthorized={onUnauthorized}
          />
        </Step>
      </ol>
      <div className="setup-optional">
        <p>
          Optional: phone notifications {optional.ntfy_configured ? "on" : "off"} · LaTeX for
          resumes {optional.latex_enabled ? "on" : "off"} · <Link to="/picks">OSS Scout</Link>{" "}
          {optional.scout_connected ? "connected" : "not connected"}.
          {optional.ntfy_configured && optional.latex_enabled && optional.scout_connected ? null : (
            <>
              {" "}
              See <code>docs/install.md</code> in the repository.
            </>
          )}
        </p>
        <p>
          <Link to="/providers" className="setup-link">
            Providers
          </Link>{" "}
          ·{" "}
          <Link to="/devices" className="setup-link">
            Devices
          </Link>
        </p>
      </div>
    </section>
  );
}
