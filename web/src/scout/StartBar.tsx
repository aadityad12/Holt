/** One field to start from: a pick, a repository that is here already, or a link to clone. */
import type {
  ChatModelsResponse,
  InboxItem,
  PickAvailability,
  ProjectDto,
  SessionsResponse,
} from "@holt/shared";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ApiResponseError, postProject, UnauthorizedError } from "../api.js";
import { PlusIcon } from "../components/icons.js";
import { canonicalItemKey, itemHeadline, modeFromItem } from "../pick-helpers.js";
import { reviewHandoff } from "../pulls/handoff.js";
import { issueMessage, kindOf, startPick, targetOf } from "./start.js";

type Option =
  | { kind: "pick"; id: string; label: string; hint: string; item: InboxItem }
  | {
      kind: "issue" | "pull" | "unknown" | "repo";
      id: string;
      label: string;
      hint: string;
      repo: string;
      /** The issue or the pull request. */
      about: string | null;
    };

const KINDS = { pick: "Pick", issue: "Issue", pull: "Review", unknown: "GitHub", repo: "Repo" };
const PICKS_SHOWN = 6;
const REPOS_SHOWN = 5;

/** What can be started from this text, the best match first. */
export function startOptions(
  text: string,
  picks: readonly InboxItem[],
  projects: readonly ProjectDto[],
): Option[] {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (found: string) => words.every((word) => found.toLowerCase().includes(word));
  const target = targetOf(text);
  const about = target?.about ?? null;
  const options: Option[] = picks
    .filter((item) =>
      about === null
        ? matches(`${item.key} ${itemHeadline(item)}`)
        : about.kind !== "pull" && canonicalItemKey(item.key) === canonicalItemKey(about.key),
    )
    .slice(0, PICKS_SHOWN)
    .map((item) => ({
      kind: "pick",
      id: `pick:${item.key}`,
      label: itemHeadline(item),
      hint: item.key,
      item,
    }));
  if (target !== null && about !== null && options.length === 0) {
    const { repo } = target;
    const { key, kind } = about;
    const cloned = projects.some((known) => known.repo?.toLowerCase() === repo.toLowerCase());
    options.push({
      kind,
      id: `${kind}:${key}`,
      label: { issue: `Work on ${key}`, pull: `Review pull request ${key}`, unknown: key }[kind],
      hint:
        kind === "unknown"
          ? "Issue or pull request"
          : cloned
            ? "New chat"
            : "Clone and start a chat",
      repo,
      about: key,
    });
  }
  const repos = projects.filter(
    ({ repo, name }) =>
      repo !== null &&
      (target === null
        ? matches(`${repo} ${name}`)
        : repo.toLowerCase() === target.repo.toLowerCase()),
  );
  options.push(
    ...repos.slice(0, REPOS_SHOWN).map(({ id, repo }): Option => ({
      kind: "repo",
      id: `repo:${id}`,
      label: repo!,
      hint: "New chat",
      repo: repo!,
      about: null,
    })),
  );
  if (target !== null && repos.length === 0) {
    options.push({
      kind: "repo",
      id: `clone:${target.repo}`,
      label: target.repo,
      hint: "Clone and start a chat",
      repo: target.repo,
      about: null,
    });
  }
  return options;
}

export function StartBar({
  picks,
  projects,
  sessions,
  models,
  initial = "",
  compact = false,
  onStarted,
  onUnauthorized,
}: {
  picks: readonly InboxItem[];
  projects: readonly ProjectDto[];
  sessions: SessionsResponse | null;
  models: ChatModelsResponse | null;
  /** Text to begin with, from a link that led here. */
  initial?: string;
  compact?: boolean;
  onStarted: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const ids = useId();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const here = useRef(true);
  const [text, setText] = useState(initial);
  const [open, setOpen] = useState(initial !== "");
  const [at, setAt] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [refused, setRefused] = useState<{ item: InboxItem; reason: PickAvailability } | null>(
    null,
  );
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  useEffect(() => {
    if (initial === "") return;
    setText(initial);
    setOpen(true);
    input.current?.focus();
  }, [initial]);
  const options = useMemo(() => startOptions(text, picks, projects), [text, picks, projects]);
  const chosen = Math.min(at, options.length - 1);
  const shown = open && busy === "";

  const run = (label: string, work: () => Promise<void>, failure: string) => {
    setBusy(label);
    setError("");
    setRefused(null);
    void work()
      .catch((problem: unknown) => {
        if (problem instanceof UnauthorizedError) onUnauthorized();
        else if (here.current) {
          setError(
            problem instanceof ApiResponseError && problem.detail ? problem.detail : failure,
          );
        }
      })
      .finally(() => {
        if (here.current) setBusy("");
      });
  };

  const work = (item: InboxItem, anyway = false) =>
    run(
      "Checking the issue…",
      async () => {
        const mode = modeFromItem(item);
        if (sessions === null || mode === undefined) {
          setError("This pick cannot be started from here. Open it in the list below.");
          return;
        }
        const outcome = await startPick(item.key, {
          slug: item.slug,
          mode,
          sessions,
          models,
          anyway,
        });
        if (!here.current) return;
        if (outcome.kind === "started") {
          void onStarted();
          navigate(outcome.path);
        } else if (outcome.kind === "refused") setRefused({ item, reason: outcome.reason });
        else setError(outcome.message);
      },
      "The chat could not be started.",
    );

  const choose = (option: Option | undefined) => {
    if (option === undefined || busy !== "") return;
    setOpen(false);
    if (option.kind === "pick") {
      work(option.item);
      return;
    }
    const known = projects.find(({ repo }) => repo?.toLowerCase() === option.repo.toLowerCase());
    const { repo, about } = option;
    const cloning = `Cloning ${repo}. A large one can take a few minutes.`;
    run(
      about === null || option.kind === "issue" ? cloning : "Asking GitHub…",
      async () => {
        const kind = option.kind === "unknown" ? await kindOf(about!) : option.kind;
        if (kind === null) {
          setError(
            `Holt could not find out whether ${about} is an issue or a pull request. Paste its full link from GitHub.`,
          );
          return;
        }
        const pull = kind === "pull" ? await reviewHandoff(about!) : null;
        if (!here.current) return;
        setBusy(cloning);
        const { id } = known ?? (await postProject({ repo }));
        if (!here.current) return;
        navigate(
          `/picks/new?project=${encodeURIComponent(id)}`,
          about === null
            ? {}
            : pull === null
              ? { state: { prefillMessage: issueMessage(about), issue: about } }
              : { state: { prefillMessage: pull.message, pull } },
        );
      },
      "The chat could not be prepared.",
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!shown) setOpen(true);
      else if (options.length > 0) {
        const next =
          (chosen + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
        setAt(next);
        document.getElementById(`${ids}-${next}`)?.scrollIntoView?.({ block: "nearest" });
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (shown) choose(options[chosen]);
      else setOpen(true);
    } else if (event.key === "Escape" && shown) {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className="start-bar">
      <div className="start-field" data-busy={busy !== ""}>
        <PlusIcon />
        <label htmlFor={`${ids}-input`}>New chat</label>
        <input
          id={`${ids}-input`}
          ref={input}
          role="combobox"
          aria-expanded={shown}
          aria-controls={`${ids}-list`}
          aria-autocomplete="list"
          aria-activedescendant={shown && chosen >= 0 ? `${ids}-${chosen}` : undefined}
          placeholder={
            compact
              ? "Pick, repository or link"
              : "Choose a pick or a repository, or paste a GitHub link"
          }
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={text}
          readOnly={busy !== ""}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(event) => {
            setText(event.target.value);
            setAt(0);
            setOpen(true);
            setError("");
            setRefused(null);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {shown ? (
        <ul id={`${ids}-list`} role="listbox" aria-label="Start from" className="start-list">
          {options.map((option, index) => (
            <li
              key={option.id}
              id={`${ids}-${index}`}
              role="option"
              data-kind={option.kind}
              aria-selected={index === chosen}
              // Before the field loses the focus, which closes the list.
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => setAt(index)}
              onClick={() => choose(option)}
            >
              <span className="start-kind">{KINDS[option.kind]}</span>
              <span className="start-label">{option.label}</span>
              <span className="start-hint">{option.hint}</span>
            </li>
          ))}
          {options.length === 0 ? (
            <li className="start-none" role="presentation">
              {text.trim() === ""
                ? "Paste the link of a GitHub repository, issue or pull request to start."
                : "Nothing matches. A repository looks like owner/name, or paste its link."}
            </li>
          ) : null}
        </ul>
      ) : null}
      {busy === "" ? null : (
        <p className="start-note" role="status">
          {busy}
        </p>
      )}
      {error === "" ? null : (
        <p className="start-note error-text" role="alert">
          {error}
        </p>
      )}
      {refused === null ? null : (
        <div className="start-note start-refused" role="alert">
          <p>
            {refused.reason.reason}{" "}
            {refused.reason.url === null ? null : (
              <a href={refused.reason.url} target="_blank" rel="noopener noreferrer nofollow">
                See it on GitHub
              </a>
            )}
          </p>
          <button type="button" className="btn-secondary" onClick={() => work(refused.item, true)}>
            Start anyway
          </button>
        </div>
      )}
    </div>
  );
}
