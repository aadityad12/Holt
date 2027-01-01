/**
 * The owner shell tab: asks whether the shell may be opened, says why when it
 * may not, and otherwise shows it under a banner that says whose it is. The
 * server makes the same checks again when the socket is opened.
 */
import type { OwnerShellResponse } from "@holt/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { UnauthorizedError } from "../api.js";
import { fetchOwnerShell, type OwnerShellPreflight } from "../api/owner-shell.js";
import type { ConnectionStatus } from "../terminal/connection.js";
import { TerminalView } from "../terminal/TerminalView.js";

export interface OwnerShellTabProps {
  sessionId: string;
  onUnauthorized: () => void;
}

type Refusal = Extract<OwnerShellPreflight, { ok: false }>;

type State =
  | { kind: "checking" }
  | { kind: "open"; shell: OwnerShellResponse }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "error" };

function RefusalView({ status, refusal }: Refusal) {
  if (refusal?.code === "disabled") {
    return (
      <p>
        The owner shell is turned off, as it is by default. To use it, set{" "}
        <code>enabled = true</code> and <code>unix_user</code> under <code>[owner_shell]</code> in{" "}
        <code>config.toml</code>, run <code>deploy/provision.sh</code> and restart Holt.
      </p>
    );
  }
  if (refusal?.code === "stale_sign_in") {
    return (
      <>
        <p className="error-text" role="alert">
          {refusal.error}
        </p>
        <p>
          Make a code on the box with <code>sudo -u holt holt-admin pair</code>, then{" "}
          <a href="/pair">pair this browser again</a>.
        </p>
      </>
    );
  }
  return (
    <>
      <p className="error-text" role="alert">
        {refusal?.error ?? `Holt refused to open the owner shell (status ${status}).`}
      </p>
      {refusal?.clones?.map((clone) => (
        <div key={clone.path} className="work-findings">
          <p>
            <strong>{clone.repo}</strong> <code>{clone.path}</code>
          </p>
          <ul>
            {clone.findings.map((finding, index) => (
              <li key={index}>
                {finding.kind}: {finding.detail} <code>{finding.path}</code>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

function Banner({ shell }: { shell: OwnerShellResponse }) {
  return (
    <div className="work-shell-banner" role="note">
      <p>
        <strong>This shell runs as {shell.unix_user}. Commands here can push to GitHub.</strong>
      </p>
      {shell.clones.length === 0 ? null : (
        <ul>
          {shell.clones.map((clone) => (
            <li key={clone.path}>
              {clone.repo}: <code>{clone.path}</code>
            </li>
          ))}
        </ul>
      )}
      <p>
        Use <code>holtgit</code>, not <code>git</code>, to push from a shared clone:{" "}
        <code>
          holtgit -C {shell.clone_path ?? "<clone>"} push
          https://github.com/&lt;you&gt;/&lt;repo&gt; &lt;branch&gt;
        </code>
      </p>
    </div>
  );
}

export function OwnerShellTab({ sessionId, onUnauthorized }: OwnerShellTabProps) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [ended, setEnded] = useState(false);
  /** A new number mounts a new terminal. */
  const [opening, setOpening] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);

  /** `keep` leaves an open terminal in place unless the server now refuses. */
  const check = useCallback(
    (keep: boolean) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      if (!keep) setState({ kind: "checking" });
      void fetchOwnerShell(sessionId, { signal: controller.signal }).then(
        (answer) => {
          if (controller.signal.aborted) return;
          if (answer.ok) setState({ kind: "open", shell: answer.shell });
          else setState({ kind: "refused", refusal: answer });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else if (!keep) setState({ kind: "error" });
        },
      );
    },
    [sessionId, onUnauthorized],
  );

  useEffect(() => {
    check(false);
    return () => request.current?.abort();
  }, [check]);

  const again = (): void => {
    setEnded(false);
    setOpening((value) => value + 1);
    check(false);
  };

  const onStatus = (status: ConnectionStatus): void => {
    // A browser is not told why an upgrade was refused or a session expired/refused: ask.
    if (status === "reconnecting" || status === "disconnected") check(true);
    if (status === "disconnected") setEnded(true);
    if (status === "connected") setEnded(false);
  };

  if (state.kind === "checking") {
    return <p className="page-lead">Checking whether the owner shell may be opened…</p>;
  }
  if (state.kind !== "open") {
    return (
      <div className="work-shell-refused">
        {state.kind === "refused" ? (
          <RefusalView {...state.refusal} />
        ) : (
          <p className="error-text" role="alert">
            Unable to ask Holt about the owner shell.
          </p>
        )}
        <button type="button" className="btn-secondary" onClick={again}>
          Check again
        </button>
      </div>
    );
  }
  return (
    <>
      <Banner shell={state.shell} />
      {ended ? (
        <p>
          <button type="button" className="btn-secondary" onClick={again}>
            Open the shell again
          </button>
        </p>
      ) : null}
      <TerminalView
        key={opening}
        wsPath={`/ws/owner-shell?sessionId=${encodeURIComponent(sessionId)}`}
        onStatus={onStatus}
      />
    </>
  );
}
