import type { ProviderReadinessState, ProviderStatusDto } from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { fetchProviders, postProviderCheck, UnauthorizedError } from "../api.js";
import { relativeTime } from "../relative-time.js";
import { LoadError } from "./LoadError.js";
import { CopyLine } from "./PairDevicePanel.js";
import "../styles/setup.css";

const STATES: Readonly<Record<ProviderReadinessState, { label: string; badge: string }>> = {
  ready: { label: "Ready", badge: "badge badge--run-done" },
  signed_out: { label: "Sign in required", badge: "badge badge--pending" },
  sign_in_expired: { label: "Sign-in expired", badge: "badge badge--pending" },
  not_installed: { label: "Not installed", badge: "badge" },
  unsupported_account: { label: "Unsupported account", badge: "badge badge--pending" },
  unknown: { label: "Status unavailable", badge: "badge" },
};

/** Opens the shell the sign-in commands are for. */
export const AGENT_SHELL = "sudo -u agent -i";

export const needsSignIn = (state: ProviderReadinessState): boolean =>
  state === "signed_out" || state === "sign_in_expired";

/** One provider: its state, how to sign in, and a check. Also in the setup card. */
export function ProviderRow({
  provider,
  brief = false,
  onChecked,
  onUnauthorized,
}: {
  provider: ProviderStatusDto;
  /** In the setup card, which says once how to open the shell the command is for. */
  brief?: boolean;
  /** With the state the check found. */
  onChecked: (provider: ProviderStatusDto) => void;
  onUnauthorized: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [said, setSaid] = useState<{ failed: boolean; text: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const { label, state, sign_in_command: command } = provider;

  const check = async (): Promise<void> => {
    const { signal } = (request.current = new AbortController());
    setChecking(true);
    setSaid(null);
    try {
      const found = await postProviderCheck(provider.provider, { signal });
      // The check does not name the command, which a provider that was ready did not need.
      const listed =
        needsSignIn(found.state) && command === undefined
          ? (await fetchProviders({ signal }).catch(() => null))?.providers.find(
              (entry) => entry.provider === provider.provider,
            )
          : undefined;
      if (signal.aborted) return;
      const signIn = command ?? listed?.sign_in_command;
      setChecking(false);
      setSaid({ failed: false, text: found.detail });
      onChecked({
        ...provider,
        state: found.state,
        detail: found.detail,
        checked_at: new Date().toISOString(),
        models_count: found.models_count ?? provider.models_count,
        ...(signIn === undefined ? {} : { sign_in_command: signIn }),
      });
    } catch (error: unknown) {
      if (signal.aborted) return;
      if (error instanceof UnauthorizedError) return onUnauthorized();
      setChecking(false);
      setSaid({ failed: true, text: "The check did not finish. Try again." });
    }
  };

  const signIn = needsSignIn(state) ? command : undefined;
  // The commands below say the same as the reason of a sign-in.
  const detail = signIn === undefined && state !== "ready" ? provider.detail : undefined;
  return (
    <li className="provider-row">
      <div className="provider-line">
        <strong>{label}</strong>
        <span className={STATES[state].badge}>{STATES[state].label}</span>
        <span className="provider-meta" hidden={brief}>
          {state === "ready" && provider.models_count > 0
            ? `${provider.models_count} ${provider.models_count === 1 ? "model" : "models"} · `
            : ""}
          Checked {relativeTime(provider.checked_at)}
        </span>
        <button
          type="button"
          className="btn-secondary"
          aria-label={`Check ${label}`}
          disabled={checking}
          onClick={() => void check()}
        >
          {checking ? "Checking…" : "Check"}
        </button>
      </div>
      {said !== null ? (
        <p
          className={said.failed ? "error-text" : "provider-detail"}
          role={said.failed ? "alert" : "status"}
        >
          {said.text}
        </p>
      ) : detail !== undefined ? (
        <p className="provider-detail">{detail}</p>
      ) : null}
      {signIn === undefined ? null : (
        <div className="provider-sign-in">
          {brief ? null : (
            <>
              <p>On the host, open a shell as the agent, sign in, then check here again:</p>
              <CopyLine text={AGENT_SHELL} what="shell command" />
            </>
          )}
          <CopyLine text={signIn} what="sign-in command" />
        </div>
      )}
    </li>
  );
}

/** `list` with `next` in the place of the provider of the same name. */
export function withProvider(
  list: readonly ProviderStatusDto[],
  next: ProviderStatusDto,
): ProviderStatusDto[] {
  return list.map((entry) => (entry.provider === next.provider ? next : entry));
}

/** System → Providers: whether each chat provider's CLI is signed in on the box. */
export function ProvidersPage({
  onChanged,
  onUnauthorized,
}: {
  /** After a check or a refresh: which models can be used may have changed. */
  onChanged?: () => void;
  onUnauthorized: () => void;
}) {
  const [providers, setProviders] = useState<readonly ProviderStatusDto[] | null>(null);
  const [request, setRequest] = useState({ refresh: false });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /** Rows start afresh with each answer, without what an earlier check said. */
  const [answers, setAnswers] = useState(0);
  const changed = useRef(onChanged);
  useEffect(() => {
    changed.current = onChanged;
  });

  useEffect(() => {
    const { refresh } = request;
    const abort = new AbortController();
    void fetchProviders({ refresh, signal: abort.signal }).then(
      (body) => {
        if (abort.signal.aborted) return;
        setProviders(body.providers);
        setAnswers((count) => count + 1);
        setLoading(false);
        if (refresh) changed.current?.();
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        if (error instanceof UnauthorizedError) return onUnauthorized();
        setFailed(true);
        setLoading(false);
      },
    );
    return () => abort.abort();
  }, [request, onUnauthorized]);

  const load = (refresh: boolean): void => {
    setLoading(true);
    setFailed(false);
    setRequest({ refresh });
  };

  return (
    <section className="setup-page" aria-labelledby="providers-heading">
      <div className="setup-head">
        <h1 id="providers-heading" className="page-title">
          Providers
        </h1>
        <button
          type="button"
          className="btn-secondary"
          disabled={loading}
          onClick={() => load(true)}
        >
          {loading && providers !== null ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      <p className="page-lead">
        Chats run on these command-line agents, signed in on the host. Holt never sees the account
        or its token.
      </p>
      {failed ? (
        <LoadError
          message="Unable to load the providers."
          onRetry={() => load(providers !== null)}
        />
      ) : null}
      {providers === null ? (
        failed ? null : (
          <p role="status">Loading providers…</p>
        )
      ) : providers.length === 0 ? (
        <p>
          No chat provider is set up. Add one to Holt’s config file (usually{" "}
          <code>/etc/holt/config.toml</code>), then restart Holt.
        </p>
      ) : (
        <ul className="card provider-list" aria-label="Providers">
          {providers.map((provider) => (
            <ProviderRow
              key={`${provider.provider}-${answers}`}
              provider={provider}
              onChecked={(next) => {
                setProviders((list) => withProvider(list ?? [], next));
                onChanged?.();
              }}
              onUnauthorized={onUnauthorized}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
