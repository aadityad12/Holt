/** A pull request as its page on GitHub shows it: the conversation, the checks and the files. */
import type { PullAbout, PullCheck, PullDetailResponse, PullDto, PullTask } from "@holt/shared";
import { useMemo, useState, type ReactNode } from "react";
import { PullFiles } from "../pulls/PullFiles.js";
import { Conversation, type Talk } from "./Conversation.js";
import {
  Avatar,
  CheckMark,
  Fact,
  GithubIcon,
  Labels,
  Outside,
  Person,
  PullState,
  When,
  type IconName,
} from "./parts.js";

type Tab = "talk" | "checks" | "files";

const REVIEWED: Record<PullAbout["reviewers"][number]["state"], [IconName, string]> = {
  approved: ["check", "approved"],
  changes: ["changes", "requested changes"],
  commented: ["comment", "commented"],
  waiting: ["dot", "asked for a review"],
};

/** "1 failing, 2 running, 8 successful checks". */
function sumOf(checks: readonly PullCheck[]): string {
  const count = (state: PullCheck["state"]) =>
    checks.filter((check) => check.state === state).length;
  const parts = [
    [count("failed"), "failing"],
    [count("running"), "in progress"],
    [count("skipped"), "skipped"],
    [count("passed"), "successful"],
  ].flatMap(([number, word]) => (number === 0 ? [] : [`${number} ${word}`]));
  return `${parts.join(", ")} ${checks.length === 1 ? "check" : "checks"}`;
}
/** The one sign for all of them. */
const worstOf = (checks: readonly PullCheck[]): PullCheck["state"] =>
  (["failed", "running", "passed"] as const).find((state) =>
    checks.some((check) => check.state === state),
  ) ?? "skipped";

/** What GitHub shows below the conversation: whether it could be merged. */
function MergeBox({ about, onChecks }: { about: PullAbout; onChecks: () => void }) {
  const { checks, reviewers } = about;
  const by = (state: string) => reviewers.filter((reviewer) => reviewer.state === state).length;
  const [changes, approved] = [by("changes"), by("approved")];
  const state = worstOf(checks);
  return (
    <section className="gh-merge" aria-label="Reviews and checks">
      <div>
        <CheckMark state={changes > 0 ? "failed" : approved > 0 ? "passed" : "running"} />
        <p>
          <strong>
            {changes > 0
              ? "Changes requested"
              : approved > 0
                ? "Changes approved"
                : "Review required"}
          </strong>
          <span>
            {changes > 0
              ? `${changes} ${changes === 1 ? "review asks" : "reviews ask"} for changes.`
              : approved > 0
                ? `${approved} ${approved === 1 ? "review approves" : "reviews approve"} it.`
                : "Nobody has approved it yet."}
          </span>
        </p>
      </div>
      {checks.length === 0 ? null : (
        <div>
          <CheckMark state={state} />
          <p>
            <strong>
              {state === "failed"
                ? "Some checks were not successful"
                : state === "running"
                  ? "Some checks haven't completed yet"
                  : state === "passed"
                    ? "All checks have passed"
                    : "No checks were run"}
            </strong>
            <button type="button" onClick={onChecks}>
              {sumOf(checks)}
            </button>
          </p>
        </div>
      )}
    </section>
  );
}

function Checks({
  checks,
  tasks,
  onFix,
}: {
  checks: readonly PullCheck[];
  /** What a chat is asked to do about those that failed. */
  tasks: NonNullable<PullDetailResponse["chat"]>["checks"];
  onFix: (task: PullTask) => void;
}) {
  return checks.length === 0 ? (
    <p className="gh-empty">There are no checks.</p>
  ) : (
    <ul className="gh-checks">
      {checks.map(({ name, state, url }, index) => {
        const task = state === "failed" ? tasks.find((known) => known.name === name) : undefined;
        return (
          <li key={`${name}${index}`}>
            <CheckMark state={state} />
            <span>{name}</span>
            {task === undefined ? null : (
              <button type="button" className="message-quote" onClick={() => onFix(task)}>
                Fix this check
              </button>
            )}
            {url === null ? null : <Outside href={url}>Details</Outside>}
          </li>
        );
      })}
    </ul>
  );
}

export function PullView({
  pull,
  detail,
  heading: Heading = "h3",
  onQuote,
  onGoTo,
  onFix,
  children,
}: {
  pull: PullDto;
  /** Null while it is being read. */
  detail: PullDetailResponse | null;
  heading?: "h1" | "h3";
  onQuote: Talk["onQuote"];
  onGoTo: Talk["onGoTo"];
  /** Hands a failed check to a chat. */
  onFix: (task: PullTask) => void;
  /** Above the views: what is asked of the owner. */
  children?: ReactNode;
}) {
  const [tab, setTab] = useState<Tab>("talk");
  const about = detail?.about ?? null;
  const author = about?.description.by ?? null;
  const open = useMemo(() => new Set(detail?.open), [detail]);
  const talk = { repo: pull.repo, author, open, onQuote, onGoTo };
  const said = detail?.messages ?? [];
  const tabs: [Tab, string, number | null][] = [
    ["talk", "Conversation", detail === null ? null : said.length],
    ["checks", "Checks", about === null ? null : about.checks.length],
    ["files", "Files changed", about?.changed_files ?? detail?.files?.length ?? null],
  ];
  return (
    <article className="gh-page">
      <p className="gh-where">
        <Outside href={pull.url} title="Open it on GitHub">
          {pull.repo} <strong>#{pull.number}</strong> <GithubIcon name="out" />
        </Outside>
      </p>
      <Heading className="gh-title">{pull.title === "" ? pull.key : pull.title}</Heading>
      <p className="gh-line">
        <PullState state={pull.state === "open" && about?.draft === true ? "draft" : pull.state} />
        {about === null ? null : (
          <span>
            <Person login={author} />{" "}
            {pull.state === "merged"
              ? "merged"
              : pull.state === "open"
                ? "wants to merge"
                : "wanted to merge"}{" "}
            {about.commits} {about.commits === 1 ? "commit" : "commits"} into{" "}
            <code className="gh-branch">{about.base}</code> from{" "}
            <code className="gh-branch">{about.head}</code>
          </span>
        )}
      </p>
      {children}
      <div className="gh-tabs">
        <div role="group" aria-label="Pull request">
          {tabs.map(([id, label, count]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
              {label}
              {count === null ? null : <span className="gh-count">{count}</span>}
            </button>
          ))}
        </div>
        {about === null ? null : (
          <span className="changes-counts">
            <span className="changes-added">+{about.added}</span>{" "}
            <span className="changes-removed">−{about.removed}</span>
          </span>
        )}
      </div>
      {detail === null ? null : tab === "files" ? (
        <PullFiles detail={detail} talk={talk} />
      ) : tab === "checks" ? (
        <Checks checks={about?.checks ?? []} tasks={detail.chat?.checks ?? []} onFix={onFix} />
      ) : (
        <>
          {about === null ? null : (
            <dl className="gh-facts">
              {about.reviewers.length === 0 ? null : (
                <Fact name="Reviewers">
                  {about.reviewers.map(({ state, ...person }) => (
                    <span key={person.login} className="gh-face" data-state={state}>
                      <Avatar {...person} />
                      <Person login={person.login} />
                      <span title={REVIEWED[state][1]}>
                        <GithubIcon name={REVIEWED[state][0]} />
                        <span className="visually-hidden">{REVIEWED[state][1]}</span>
                      </span>
                    </span>
                  ))}
                </Fact>
              )}
              {about.labels.length === 0 ? null : (
                <Fact name="Labels">
                  <Labels labels={about.labels} />
                </Fact>
              )}
            </dl>
          )}
          {detail.messages_cut ? (
            <p className="gh-more">
              <Outside href={pull.url}>Older messages are on GitHub</Outside>
            </p>
          ) : null}
          <Conversation messages={about === null ? said : [about.description, ...said]} talk={talk}>
            {pull.state === "open" && about !== null ? (
              <MergeBox about={about} onChecks={() => setTab("checks")} />
            ) : pull.finished_at === null ? null : (
              <p className="gh-event" data-verdict={pull.state}>
                <span className="gh-event-icon">
                  <GithubIcon name={pull.state === "merged" ? "merged" : "closed"} />
                </span>
                <span>
                  This was {pull.state} <When at={pull.finished_at} />
                </span>
              </p>
            )}
          </Conversation>
        </>
      )}
    </article>
  );
}
