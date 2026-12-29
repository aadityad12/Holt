import type { IssueResponse } from "@holt/shared";
import { Conversation, type Talk } from "./Conversation.js";
import { Avatar, Fact, GithubIcon, IssueState, Labels, Outside, Person, When } from "./parts.js";

/** An issue as its page on GitHub shows it. */
export function IssueView({ issue, onQuote }: { issue: IssueResponse; onQuote: Talk["onQuote"] }) {
  const [repo = "", number = ""] = issue.key.split("#");
  const [first] = issue.messages;
  const comments = issue.messages.length - 1;
  return (
    <article className="gh-page">
      <p className="gh-where">
        <Outside href={issue.url} title="Open it on GitHub">
          {repo} <strong>#{number}</strong> <GithubIcon name="out" />
        </Outside>
      </p>
      <h3 className="gh-title">{issue.title}</h3>
      <p className="gh-line">
        <IssueState {...issue} />
        {first === undefined ? null : (
          <span>
            <Person login={first.by} /> opened this issue <When at={first.at} /> · {comments}
            {issue.messages_cut ? "+" : ""} {comments === 1 ? "comment" : "comments"}
          </span>
        )}
      </p>
      <dl className="gh-facts">
        {issue.assignees.length === 0 ? null : (
          <Fact name="Assignees">
            {issue.assignees.map((person) => (
              <span key={person.login} className="gh-face">
                <Avatar {...person} />
                <Person login={person.login} />
              </span>
            ))}
          </Fact>
        )}
        {issue.labels.length === 0 ? null : (
          <Fact name="Labels">
            <Labels labels={issue.labels} />
          </Fact>
        )}
      </dl>
      <Conversation messages={issue.messages} talk={{ repo, author: first?.by ?? null, onQuote }}>
        {issue.messages_cut ? (
          <p className="gh-more">
            <Outside href={issue.url}>More comments are on GitHub</Outside>
          </p>
        ) : null}
      </Conversation>
    </article>
  );
}
