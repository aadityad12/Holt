import type { ArenaMatchSummaryDto, ArenaRecipeDto, ArenaSetupKeyDto } from "@holt/shared";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { arenaRefusal, fetchArenaMatch, fetchArenaRecipe } from "../api/arena.js";
import { LoadError } from "../components/LoadError.js";
import { chatHandoffOf, setupKey, type Catalog } from "./format.js";

export interface AuthProps {
  onUnauthorized: () => void;
}

/** How often a page asks again while a match runs. */
export const ARENA_POLL_MS = 4000;

export const DOLLARS_NOTE = "API cost is an estimate of equivalent API usage, not a bill.";

/** What went wrong, for the owner: the known refusals in plain words, else the server's message. */
export function refusalText(failure: unknown, fallback: string): string {
  const refusal = arenaRefusal(failure);
  switch (refusal?.error) {
    case "match_in_progress":
      return "Another match has not ended yet. Start this one when it has.";
    case "runner_unavailable":
      return "Matches are not turned on in this Holt’s server yet.";
    case "match_not_running":
      return "This match has already ended.";
    case "recipe_exists":
      return "There is already a setup with this name. Give this one another name.";
    default:
      return refusal?.message ?? fallback;
  }
}

export interface Loaded<T> {
  data: T | undefined;
  /** The last failure. `data` may still hold an earlier answer. */
  failure: unknown;
  reload: () => void;
  setData: (data: T) => void;
}

/**
 * Loads when `load` or `place` changes and on `reload`, and keeps asking while `active` says the
 * answer is still changing. A failed poll keeps the last answer and is tried again. Where `place`
 * is null, nobody looks at the answer: it is kept and not asked for.
 */
export function useLoad<T>(
  load: (signal: AbortSignal) => Promise<T>,
  active: (data: T) => boolean = never,
  place: string | null = "",
): Loaded<T> {
  const [state, setState] = useState<{ source: unknown; data?: T; failure?: unknown }>({
    source: load,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (place === null) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: T | undefined;
    const ask = () => {
      void load(signal).then(
        (data) => {
          if (signal.aborted) return;
          last = data;
          setState({ source: load, data });
          if (active(data)) timer = setTimeout(ask, ARENA_POLL_MS);
        },
        (failure: unknown) => {
          if (signal.aborted || failure instanceof UnauthorizedError) return;
          setState((now) =>
            now.source === load ? { ...now, failure } : { source: load, failure },
          );
          if (last !== undefined) timer = setTimeout(ask, ARENA_POLL_MS);
        },
      );
    };
    ask();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load, active, place, attempt]);
  const reload = useCallback(() => setAttempt((count) => count + 1), []);
  const setData = useCallback((data: T) => setState({ source: load, data }), [load]);
  // An answer to an earlier question, such as another match, is not shown.
  const current = state.source === load ? state : undefined;
  return { data: current?.data, failure: current?.failure, reload, setData };
}

const never = () => false;

type MatchState = Pick<ArenaMatchSummaryDto, "status" | "running_runs">;

export const isRunning = ({ status }: MatchState) => status === "running";

/** Cancelled, while a run of it is still being ended. */
export const isStopping = (match: MatchState) => !isRunning(match) && match.running_runs > 0;

/** Still changing, and in the way of another match. */
export const isActive = (match: MatchState) => isRunning(match) || isStopping(match);

/** One match, kept current while it runs or stops. */
export function useMatch(id: string, onUnauthorized: () => void) {
  const load = useCallback(
    (signal: AbortSignal) =>
      fetchArenaMatch(id, { signal, onUnauthorized }).then((answer) => answer.match),
    [id, onUnauthorized],
  );
  return useLoad(load, isActive);
}

/**
 * Resolves exact setup versions from `recipes`, fetching historical versions only for any
 * `recipe_id@version` that is not the latest. Never fetches when all requested versions are latest.
 */
export function useRecipeVersions(
  refs: readonly ArenaSetupKeyDto[],
  recipes: Catalog["recipes"],
  onUnauthorized: () => void,
) {
  const [fetched, setFetched] = useState<{
    versions: ReadonlyMap<string, ArenaRecipeDto>;
    settledIds: ReadonlySet<string>;
    foundIds: ReadonlySet<string>;
  }>(() => ({ versions: new Map(), settledIds: new Set(), foundIds: new Set() }));

  const neededIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ref of refs) {
      const hasLatest = recipes?.some(
        (recipe) => recipe.id === ref.recipe_id && recipe.version === ref.recipe_version,
      );
      if (!hasLatest) ids.add(ref.recipe_id);
    }
    return [...ids].sort();
  }, [refs, recipes]);
  const key = neededIds.join("\0");

  useEffect(() => {
    if (key === "") return undefined;
    const pending = key.split("\0").filter((id) => !fetched.settledIds.has(id));
    if (pending.length === 0) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled(
      pending.map((id) =>
        fetchArenaRecipe(id, { signal, onUnauthorized }).then((detail) => ({
          id,
          versions: detail.versions,
        })),
      ),
    ).then((outcomes) => {
      if (signal.aborted) return;
      setFetched((prev) => {
        const versions = new Map(prev.versions);
        const settledIds = new Set(prev.settledIds);
        const foundIds = new Set(prev.foundIds);
        for (const [index, outcome] of outcomes.entries()) {
          const id = pending[index]!;
          settledIds.add(id);
          if (outcome.status === "fulfilled") {
            foundIds.add(id);
            for (const entry of outcome.value.versions) {
              versions.set(`${entry.id}@${entry.version}`, entry);
            }
          } else if (outcome.reason instanceof ApiResponseError && outcome.reason.status === 404) {
            foundIds.add(id);
          }
        }
        return { versions, settledIds, foundIds };
      });
    });
    return () => controller.abort();
  }, [key, fetched.settledIds, onUnauthorized]);

  const versions = useMemo(() => {
    const all = new Map(fetched.versions);
    for (const recipe of recipes ?? []) {
      all.set(`${recipe.id}@${recipe.version}`, recipe);
    }
    return all;
  }, [fetched.versions, recipes]);

  const loading = neededIds.some((id) => !fetched.settledIds.has(id));
  const isMissing = (ref: ArenaSetupKeyDto) =>
    !versions.has(setupKey(ref)) && fetched.foundIds.has(ref.recipe_id);
  return { versions, loading, isMissing };
}

/** One button that opens a short list of links when several setups tie. */
export function ChoiceMenu({
  label,
  align = "left",
  items,
}: {
  label: string;
  align?: "left" | "right";
  items: readonly { key: string; label: string; to: string; state?: unknown }[];
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="arena-menu" ref={box}>
      <button
        ref={trigger}
        type="button"
        className="btn-secondary"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        {label}
      </button>
      {open ? (
        <div className="arena-menu-list" data-align={align} role="menu" aria-label={label}>
          {items.map((item) =>
            item.state === undefined ? (
              <ArenaLink key={item.key} to={item.to} role="menuitem" onClick={() => setOpen(false)}>
                {item.label}
              </ArenaLink>
            ) : (
              <Link
                key={item.key}
                to={item.to}
                state={item.state}
                role="menuitem"
                onClick={() => setOpen(false)}
              >
                {item.label}
              </Link>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** One action to start a general chat with a compatible setup (or choose among tied setups). */
export function UseInChat({
  setups,
  providers,
  label,
}: {
  setups: readonly { key: string; name: string; recipe: ArenaRecipeDto | undefined }[];
  providers: Catalog["providers"];
  label?: string;
}) {
  const ready = setups.flatMap((entry) => {
    if (entry.recipe === undefined) return [];
    const handoff = chatHandoffOf(entry.recipe, providers);
    return handoff === null ? [] : [{ ...entry, handoff }];
  });
  if (ready.length === 0) return null;
  if (ready.length === 1) {
    const [one] = ready as [(typeof ready)[number]];
    return (
      <Link to="/" state={one.handoff} className="btn-secondary">
        {label ?? `Use ${one.name} in a chat`}
      </Link>
    );
  }
  return (
    <ChoiceMenu
      label={label ?? "Use in a chat"}
      items={ready.map((one) => ({
        key: one.key,
        label: one.name,
        to: "/",
        state: one.handoff,
      }))}
    />
  );
}

/**
 * What the page shows, kept in its address. A change starts from the one before it, which the
 * router may not have drawn yet. Undefined takes a name out.
 */
export function useQuery() {
  const { state } = useLocation();
  const [query, setQuery] = useSearchParams();
  const latest = useRef(query);
  useEffect(() => {
    latest.current = query;
  }, [query]);
  const change = (values: Record<string, string | undefined>) => {
    const next = new URLSearchParams(latest.current);
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) next.delete(name);
      else next.set(name, value);
    }
    latest.current = next;
    setQuery(next, { replace: true, state });
  };
  return [query, change] as const;
}

/** Runs one request at a time: whether it goes on, and what went wrong with the last one. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (send: () => Promise<unknown>, fallback: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    // A request that is refused before it is sent throws at once.
    void Promise.resolve()
      .then(send)
      .catch((failure: unknown) => {
        if (!(failure instanceof UnauthorizedError)) setError(refusalText(failure, fallback));
      })
      .finally(() => setBusy(false));
  };
  return { busy, error, setError, run };
}

export function ErrorText({ id, children }: { id?: string; children: string }) {
  return children === "" ? null : (
    <p id={id} className="error-text" role="alert">
      {children}
    </p>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <p className="arena-note" role="status">
      {children}
    </p>
  );
}

/** With its own parser, which few pages of Arena need. */
const SafeMarkdown = lazy(() =>
  import("../components/SafeMarkdown.js").then((module) => ({ default: module.SafeMarkdown })),
);

/** Markdown as it reads. HTML in it is text, and an image is its description. */
export function Paper({ children }: { children: string }) {
  return (
    <div className="arena-paper">
      <Suspense fallback={<Loading>Loading…</Loading>}>
        <SafeMarkdown showHtml>{children}</SafeMarkdown>
      </Suspense>
    </div>
  );
}

/** What few need, closed under a short label. */
export function Fold({
  label,
  onOpen,
  children,
}: {
  label: string;
  onOpen?: (isOpen: boolean) => void;
  children: ReactNode;
}) {
  return (
    <details className="arena-fold" onToggle={(event) => onOpen?.(event.currentTarget.open)}>
      <summary>{label}</summary>
      {children}
    </details>
  );
}

/** A choice of which part to see. */
export function Segments<T extends string>({
  label,
  className = "",
  options,
  value,
  onPick,
}: {
  label: string;
  className?: string;
  options: readonly { id: T; text: ReactNode; name?: string }[];
  value: string;
  onPick: (id: T) => void;
}) {
  return (
    <div className={`arena-segments ${className}`} role="group" aria-label={label}>
      {options.map(({ id, text, name }) => (
        <button
          key={id}
          type="button"
          aria-label={name}
          aria-pressed={id === value}
          onClick={() => onPick(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** Shown over an answer that could not be refreshed. */
export function StaleNotice({ failure }: { failure: unknown }) {
  return failure === undefined ? null : (
    <div className="feed-notice" role="status">
      <p>Couldn’t refresh. Trying again.</p>
    </div>
  );
}

/** Where a link was followed from, so that the page it opens can lead back there. */
interface Origin {
  to: string;
  label: string;
  state: unknown;
}

function placeName(pathname: string): string {
  const [, , first, second, third] = pathname.split("/");
  if (first === undefined || first === "") return "Results";
  if (first === "new") return "New match";
  if (first === "tasks") return second === undefined ? "Tasks" : "Task";
  if (first === "setups") return second === undefined ? "Setups" : "Setup";
  return second === "runs" && third !== undefined ? "Run" : "Match";
}

/** The page the person came from, or `fallback` for an address opened by itself. */
export function useOrigin(fallback: Omit<Origin, "state">): Origin {
  const state: unknown = useLocation().state;
  const from = (state as { from?: Partial<Origin> } | null)?.from;
  return typeof from?.to === "string" && typeof from.label === "string"
    ? { to: from.to, label: from.label, state: from.state }
    : { ...fallback, state: undefined };
}

/** A link inside Arena, which remembers the page it is on. */
export function ArenaLink(props: Omit<ComponentProps<typeof Link>, "state">) {
  const { pathname, search, state } = useLocation();
  const from: Origin = { to: pathname + search, label: placeName(pathname), state };
  return <Link {...props} state={{ from }} />;
}

export function BackLink(fallback: { to: string; label: string }) {
  const { to, label, state } = useOrigin(fallback);
  return (
    <p>
      <Link to={to} state={state} className="arena-back">
        {label}
      </Link>
    </p>
  );
}

/** A detail page that has no answer yet: loading, not there, or failed. */
export function Unloaded({
  what,
  back,
  loaded,
}: {
  /** "match", "task": as it reads in a sentence. */
  what: string;
  back: { to: string; label: string };
  loaded: Pick<Loaded<unknown>, "failure" | "reload">;
}) {
  const { failure, reload } = loaded;
  const isMissing = failure instanceof ApiResponseError && failure.status === 404;
  const name = what.charAt(0).toUpperCase() + what.slice(1);
  return (
    <section aria-labelledby="arena-unloaded">
      <BackLink {...back} />
      <h1 id="arena-unloaded" className="page-title">
        {isMissing ? `${name} not found` : name}
      </h1>
      {isMissing ? (
        <p className="page-lead">There is no {what} at this address. It may have been deleted.</p>
      ) : failure === undefined ? (
        <Loading>Loading…</Loading>
      ) : (
        <LoadError message={refusalText(failure, `Unable to load the ${what}.`)} onRetry={reload} />
      )}
    </section>
  );
}

/** A button for something that cannot be undone, then a second step that says what it does. */
export function ConfirmAction({
  label,
  question,
  effect,
  confirm,
  keep,
  fallback,
  onConfirm,
}: {
  label: string;
  question: string;
  effect: string;
  confirm: string;
  keep: string;
  fallback: string;
  onConfirm: () => Promise<unknown>;
}) {
  const [asked, setAsked] = useState(false);
  const { busy, error, run } = useAction();
  const keepButton = useRef<HTMLButtonElement | null>(null);
  const askButton = useRef<HTMLButtonElement | null>(null);
  const wasAsked = useRef(false);
  useEffect(() => {
    if (asked) keepButton.current?.focus();
    else if (wasAsked.current) askButton.current?.focus();
    wasAsked.current = asked;
  }, [asked]);

  if (!asked) {
    return (
      <button
        ref={askButton}
        type="button"
        className="btn-secondary"
        onClick={() => setAsked(true)}
      >
        {label}
      </button>
    );
  }
  return (
    <div className="arena-confirm" role="group" aria-label={question}>
      <p>
        <strong>{question}</strong> {effect}
      </p>
      <div className="arena-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => run(onConfirm, fallback)}
        >
          {confirm}
        </button>
        <button
          ref={keepButton}
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => setAsked(false)}
        >
          {keep}
        </button>
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
