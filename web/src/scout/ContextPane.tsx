/** What the work is about: the issue, Scout's briefing of it, and the pull request it led to. */
import { pullKeyParts, type IssueResponse, type PullDto, type SessionDto } from "@holt/shared";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchIssue } from "../api/files.js";
import { LoadError } from "../components/LoadError.js";
import { WorkBriefing } from "../components/WorkBriefing.js";
import type { Place } from "../github/Conversation.js";
import { IssueView } from "../github/IssueView.js";
import { quoteOf } from "../github/quote.js";
import type { Handoff } from "../pulls/handoff.js";
import { Pull } from "../pulls/Pull.js";
import { useReading } from "../use-reading.js";
import { targetOf } from "./start.js";
import { TabStrip } from "./TabStrip.js";

export type ContextTab = "issue" | "briefing" | "pull";

function Issue({
  issueKey,
  onQuote,
  onPull,
  onUnauthorized,
}: {
  issueKey: string;
  onQuote: (text: string) => void;
  /** The number is not an issue's, but a pull request's. */
  onPull: () => void;
  onUnauthorized: () => void;
}) {
  const read = useCallback((signal: AbortSignal) => fetchIssue(issueKey, { signal }), [issueKey]);
  const { value: issue, error, again } = useReading<IssueResponse>(read, onUnauthorized);
  const isPull = issue?.is_pull === true;
  useEffect(() => {
    if (isPull) onPull();
  }, [isPull, onPull]);
  if (issue === null) {
    return error === "" ? (
      <p className="bench-note">Asking GitHub…</p>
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

function ChooseIssue({
  repo,
  onChoose,
}: {
  repo: string | null;
  onChoose: (key: string, isPull: boolean) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  return (
    <form
      className="context-choose"
      onSubmit={(event) => {
        event.preventDefault();
        const number = /^#?([1-9]\d{0,8})$/.exec(text.trim())?.[1];
        const about = targetOf(text)?.about;
        const key = number !== undefined && repo !== null ? `${repo}#${number}` : about?.key;
        if (key === undefined || pullKeyParts(key) === undefined) {
          setError("Enter the number of an issue or a pull request, or paste its link.");
        } else onChoose(key, about?.kind === "pull");
      }}
    >
      <label htmlFor="context-issue">Which issue or pull request is this about?</label>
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

export function ContextPane({
  session,
  repo,
  pull,
  first,
  issueKey,
  onIssue,
  onGoTo,
  onQuote,
  onHandoff,
  onPullsChanged,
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
  onHandoff: (pull: PullDto, handoff: Handoff) => Promise<void> | void;
  onPullsChanged?: (() => void) | undefined;
  onUnauthorized: () => void;
}) {
  const [chosen, setChosen] = useState<ContextTab | null>(first);
  /** The number that was named for the chat when it is a pull request's. */
  const [namedPull, setNamedPull] = useState<string | null>(null);
  const review = session.review ?? null;
  const pullKey = review?.key ?? pull?.key;
  const pullLabel = (key: string) => `Pull request #${pullKeyParts(key)?.number}`;
  const tabs: { id: ContextTab; label: string }[] = [
    {
      id: "issue",
      label: issueKey !== null && namedPull === issueKey ? pullLabel(issueKey) : "Issue",
    },
    ...(session.slug === null ? [] : [{ id: "briefing" as const, label: "Briefing" }]),
    ...(pullKey === undefined ? [] : [{ id: "pull" as const, label: pullLabel(pullKey) }]),
  ];
  if (review !== null) tabs.reverse();
  const usual: ContextTab =
    review !== null || (pull?.state === "open" && pull.turn === "you") ? "pull" : "issue";
  const wanted = chosen ?? usual;
  const tab = tabs.some(({ id }) => id === wanted) ? wanted : "issue";
  const showPull = (key: string) => (
    <Pull
      key={key}
      pullKey={key}
      known={pull?.key === key ? pull : undefined}
      reviewed={review?.key === key ? review.head : undefined}
      onHandoff={onHandoff}
      onGoTo={onGoTo}
      onChanged={onPullsChanged}
      onUnauthorized={onUnauthorized}
    />
  );
  const views: Record<ContextTab, () => ReactNode> = {
    issue: () =>
      issueKey === null ? (
        <ChooseIssue
          repo={repo}
          onChoose={(key, isPull) => {
            if (isPull) setNamedPull(key);
            onIssue(key);
          }}
        />
      ) : namedPull === issueKey ? (
        showPull(issueKey)
      ) : (
        <Issue
          key={issueKey}
          issueKey={issueKey}
          onQuote={onQuote}
          onPull={() => setNamedPull(issueKey)}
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
    pull: () => (pullKey === undefined ? null : showPull(pullKey)),
  };
  return (
    <section className="context-pane" aria-label={review === null ? "Issue" : "Pull request"}>
      <TabStrip active={tab}>
        {tabs.map(({ id, label }) => (
          <div key={id} className="code-tab" data-active={id === tab}>
            <button type="button" aria-pressed={id === tab} onClick={() => setChosen(id)}>
              {label}
              {id === "pull" && pull?.state === "open" && pull.turn === "you" ? (
                <span className="scout-tag">Your turn</span>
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
