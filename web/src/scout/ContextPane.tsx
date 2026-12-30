/** What the work is about: the issue, Scout's briefing of it, and the pull request it led to. */
import {
  pullKeyParts,
  type IssueResponse,
  type PullDetailResponse,
  type PullDto,
  type PullMessage,
  type SessionDto,
} from "@holt/shared";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiResponseError, fetchIssue, fetchPull, UnauthorizedError } from "../api.js";
import { LoadError } from "../components/LoadError.js";
import { WorkBriefing } from "../components/WorkBriefing.js";
import type { Place } from "../github/Conversation.js";
import { IssueView } from "../github/IssueView.js";
import { PullView } from "../github/PullView.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { targetOf } from "./start.js";
import { TabStrip } from "./TabStrip.js";

export type ContextTab = "issue" | "briefing" | "pull";

const REREAD_MS = 120_000;
const QUOTE_LIMIT = 2000;

/** Reads something from GitHub again and again while it is shown. */
function useReading<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onUnauthorized: () => void,
): { value: T | null; error: string; again: () => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void read(controller.signal).then(
        (found) => {
          if (controller.signal.aborted) return;
          setValue(found);
          setError("");
        },
        (failure: unknown) => {
          if (controller.signal.aborted) return;
          if (failure instanceof UnauthorizedError) onUnauthorized();
          else {
            setError(
              failure instanceof ApiResponseError && failure.detail
                ? failure.detail
                : "GitHub could not be read.",
            );
          }
        },
      );
    load();
    const stop = startVisibilityInterval(load, REREAD_MS);
    return () => {
      stop();
      controller.abort();
    };
  }, [read, onUnauthorized, attempt]);
  return { value, error, again: () => setAttempt((count) => count + 1) };
}

/** Somebody's words as they go into a message, so that the agent knows whose they are. */
export function quoteOf(message: PullMessage, where: string): string {
  const cut = message.body.slice(0, QUOTE_LIMIT);
  const text = cut.length < message.body.length ? `${cut}…` : cut;
  const place =
    message.code === null
      ? ""
      : ` on \`${message.code.path}\`${message.code.line === null ? "" : `, line ${message.code.line}`}`;
  return `${message.by === null ? "Somebody" : `@${message.by}`} wrote in ${where}${place}:\n${text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n`;
}

function Issue({
  issueKey,
  onQuote,
  onUnauthorized,
}: {
  issueKey: string;
  onQuote: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const read = useCallback((signal: AbortSignal) => fetchIssue(issueKey, { signal }), [issueKey]);
  const { value: issue, error, again } = useReading<IssueResponse>(read, onUnauthorized);
  if (issue === null) {
    return error === "" ? (
      <p className="bench-note">Reading the issue…</p>
    ) : (
      <LoadError message={error} onRetry={again} />
    );
  }
  return (
    <>
      {error === "" ? null : (
        <p className="field-hint">This may be old: it could not be read again.</p>
      )}
      <IssueView issue={issue} onQuote={(said) => onQuote(quoteOf(said, issue.key))} />
    </>
  );
}

function ChooseIssue({ repo, onChoose }: { repo: string | null; onChoose: (key: string) => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  return (
    <form
      className="context-choose"
      onSubmit={(event) => {
        event.preventDefault();
        const number = /^#?([1-9]\d{0,8})$/.exec(text.trim())?.[1];
        const key =
          number !== undefined && repo !== null
            ? `${repo}#${number}`
            : (targetOf(text)?.issue ?? null);
        if (key === null || pullKeyParts(key) === undefined) {
          setError("Enter the number of an issue, or paste its link.");
        } else onChoose(key);
      }}
    >
      <label htmlFor="context-issue">Which issue is this about?</label>
      <div>
        <input
          id="context-issue"
          className="text-field"
          placeholder="Number or link"
          autoComplete="off"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
        />
        <button type="submit" className="btn-secondary" disabled={text.trim() === ""}>
          Show it here
        </button>
      </div>
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function Pull({
  pull,
  onGoTo,
  onQuote,
  onUnauthorized,
}: {
  pull: PullDto;
  onGoTo: (place: Place) => void;
  onQuote: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const { key } = pull;
  const read = useCallback((signal: AbortSignal) => fetchPull(key, { signal }), [key]);
  const { value: detail, error, again } = useReading<PullDetailResponse>(read, onUnauthorized);
  const now = detail?.pull ?? pull;
  return (
    <>
      {error === "" ? null : <LoadError message={error} onRetry={again} />}
      <PullView
        pull={now}
        detail={detail}
        onGoTo={onGoTo}
        onQuote={(said) => onQuote(quoteOf(said, now.key))}
      />
      {detail === null && error === "" ? (
        <p className="bench-note">Reading the pull request…</p>
      ) : null}
    </>
  );
}

export function ContextPane({
  session,
  repo,
  pull,
  first,
  issueKey,
  onIssue,
  onGoTo,
  onQuote,
  onUnauthorized,
}: {
  session: SessionDto;
  repo: string | null;
  pull: PullDto | undefined;
  /** The tab that the link here asked for. */
  first: ContextTab | null;
  /** Null when the chat did not begin with one and none was named. */
  issueKey: string | null;
  onIssue: (key: string) => void;
  onGoTo: (place: Place) => void;
  onQuote: (text: string) => void;
  onUnauthorized: () => void;
}) {
  const [chosen, setChosen] = useState<ContextTab | null>(first);
  const tabs: { id: ContextTab; label: string }[] = [
    { id: "issue", label: "Issue" },
    ...(session.slug === null ? [] : [{ id: "briefing" as const, label: "Briefing" }]),
    ...(pull === undefined ? [] : [{ id: "pull" as const, label: `Pull request #${pull.number}` }]),
  ];
  const usual: ContextTab = pull?.state === "open" && pull.turn === "you" ? "pull" : "issue";
  const wanted = chosen ?? usual;
  const tab = tabs.some(({ id }) => id === wanted) ? wanted : "issue";
  const views: Record<ContextTab, () => ReactNode> = {
    issue: () =>
      issueKey === null ? (
        <ChooseIssue repo={repo} onChoose={onIssue} />
      ) : (
        <Issue
          key={issueKey}
          issueKey={issueKey}
          onQuote={onQuote}
          onUnauthorized={onUnauthorized}
        />
      ),
    briefing: () => (
      <WorkBriefing
        slug={session.slug ?? ""}
        mode={session.mode}
        embedded
        onUnauthorized={onUnauthorized}
      />
    ),
    pull: () =>
      pull === undefined ? null : (
        <Pull
          key={pull.key}
          pull={pull}
          onGoTo={onGoTo}
          onQuote={onQuote}
          onUnauthorized={onUnauthorized}
        />
      ),
  };
  return (
    <section className="context-pane" aria-label="Issue">
      <TabStrip active={tab}>
        {tabs.map(({ id, label }) => (
          <div key={id} className="code-tab" data-active={id === tab}>
            <button type="button" aria-pressed={id === tab} onClick={() => setChosen(id)}>
              {label}
              {id === "pull" && pull?.state === "open" && pull.turn === "you" ? (
                <span className="scout-tag">Reply</span>
              ) : null}
            </button>
          </div>
        ))}
      </TabStrip>
      <div className={`context-body${tab === "briefing" ? " chat-briefing-text" : ""}`}>
        {views[tab]()}
      </div>
    </section>
  );
}
