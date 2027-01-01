/**
 * What people wrote about an issue or a pull request, in the order and the shape GitHub gives
 * it. All of it is strangers' text: the Markdown goes through GithubMarkdown.
 */
import type { PullMessage } from "@holt/shared";
import { useMemo, type ReactNode } from "react";
import { CodeLines } from "../changes/Changes.js";
import { diffLines } from "../changes/lines.js";
import { GithubMarkdown } from "./GithubMarkdown.js";
import { Avatar, GithubIcon, Person, Reactions, When, type IconName } from "./parts.js";

/** Of the lines a comment was written about, the last ones. */
const HUNK_LINES = 8;

const ROLES = {
  owner: "Owner",
  member: "Member",
  collaborator: "Collaborator",
  contributor: "Contributor",
  first_timer: "First-time contributor",
};
const VERDICTS: Record<NonNullable<PullMessage["verdict"]>, [IconName, string]> = {
  approved: ["check", "approved these changes"],
  changes: ["changes", "requested changes"],
  comment: ["eye", "reviewed"],
  dismissed: ["eye", "reviewed, and the review was dismissed"],
};

/** A place in the code that a comment is about. */
export interface Place {
  path: string;
  line: number | null;
}
export interface Talk {
  /** `owner/name`, where `#12` in a text points to. */
  repo: string;
  /** Who opened it. */
  author: string | null;
  /** The messages that nothing shows to be answered. */
  open?: ReadonlySet<string>;
  /** Puts a message into a chat. */
  onQuote?: ((message: PullMessage) => void) | undefined;
  onGoTo?: ((place: Place) => void) | undefined;
}

/** Nothing to read: bots leave notes to themselves in HTML comments. */
const isBlank = (body: string) => body.replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim() === "";

const THREADS = { open: null, unknown: null, resolved: "Resolved", outdated: "Outdated" };

export function Comment({
  message,
  talk: { repo, author, open, onQuote },
  first = false,
}: {
  message: PullMessage;
  talk: Talk;
  /** It began a discussion in the code, and says what became of that. */
  first?: boolean;
}) {
  const { by, who, role, body } = message;
  const thread = first && message.code !== null ? THREADS[message.code.state] : null;
  return (
    <article className="gh-comment" data-who={who}>
      <header>
        <Avatar login={by} avatar={message.avatar} />
        <p>
          <Person login={by} /> {who === "bot" ? <span className="gh-tag">bot</span> : null}{" "}
          {message.kind === "review" ? "left a comment" : "commented"}{" "}
          <When at={message.at} href={message.url} />
        </p>
        {by !== null && by === author ? <span className="gh-tag">Author</span> : null}
        {role === null ? null : <span className="gh-tag">{ROLES[role]}</span>}
        {thread === null ? null : <span className="gh-tag">{thread}</span>}
        {open?.has(message.id) !== true ? null : (
          <span className="gh-tag" data-open="true">
            No answer yet
          </span>
        )}
        {onQuote === undefined || isBlank(body) ? null : (
          <button type="button" className="message-quote" onClick={() => onQuote(message)}>
            Ask about this
          </button>
        )}
      </header>
      <div className="gh-comment-body">
        {isBlank(body) ? (
          <p className="gh-empty">No description provided.</p>
        ) : (
          <GithubMarkdown repo={repo}>{body}</GithubMarkdown>
        )}
        {message.cut ? <p className="field-hint">The rest is on GitHub.</p> : null}
        <Reactions reactions={message.reactions} />
      </div>
    </article>
  );
}

/** The comments on one place in the code, the first one first. */
export type Thread = readonly [PullMessage, ...PullMessage[]];

export function threadsOf(messages: readonly PullMessage[]): Thread[] {
  const threads = new Map<string, [PullMessage, ...PullMessage[]]>();
  for (const message of messages) {
    if (message.code === null) continue;
    const thread = threads.get(message.code.thread);
    if (thread === undefined) threads.set(message.code.thread, [message]);
    else thread.push(message);
  }
  return [...threads.values()];
}

export function ThreadBox({
  thread,
  talk,
  withCode = false,
}: {
  thread: Thread;
  talk: Talk;
  /** With the place and the lines it is about, where they are not above it already. */
  withCode?: boolean;
}) {
  const { code } = thread[0];
  const lines = useMemo(() => diffLines(code?.hunk ?? "").slice(-HUNK_LINES), [code?.hunk]);
  const place = code === null ? "" : `${code.path}${code.line === null ? "" : `:${code.line}`}`;
  return (
    <div className="gh-thread">
      {!withCode || code === null ? null : (
        <>
          <p className="gh-thread-place">
            {talk.onGoTo === undefined ? (
              <span>{place}</span>
            ) : (
              <button
                type="button"
                title="Open it in the editor"
                onClick={() => talk.onGoTo?.({ path: code.path, line: code.line })}
              >
                {place}
              </button>
            )}
          </p>
          {lines.length === 0 ? null : (
            <CodeLines path={code.path} lines={lines} label="The lines it is about" />
          )}
        </>
      )}
      {thread.map((message, index) => (
        <Comment key={message.id} message={message} talk={talk} first={index === 0} />
      ))}
    </div>
  );
}

function Review({ message, talk }: { message: PullMessage; talk: Talk }) {
  const [icon, said] = VERDICTS[message.verdict ?? "comment"];
  return (
    <>
      <p className="gh-event" data-verdict={message.verdict}>
        <span className="gh-event-icon">
          <GithubIcon name={icon} />
        </span>
        <span>
          <Person login={message.by} /> {said} <When at={message.at} href={message.url} />
        </span>
      </p>
      {isBlank(message.body) ? null : <Comment message={message} talk={talk} />}
    </>
  );
}

export function Conversation({
  messages,
  talk,
  children,
}: {
  messages: readonly PullMessage[];
  talk: Talk;
  /** What stands below the last message. */
  children?: ReactNode;
}) {
  const threads = useMemo(
    () => new Map(threadsOf(messages).map((of) => [of[0].id, of])),
    [messages],
  );
  return (
    <div className="gh-conversation">
      {messages.map((message) => {
        if (message.kind === "review") {
          return <Review key={message.id} message={message} talk={talk} />;
        }
        if (message.code === null) {
          return <Comment key={message.id} message={message} talk={talk} />;
        }
        // The answers stand below the first one, wherever they come in time.
        const thread = threads.get(message.id);
        return thread === undefined ? null : (
          <ThreadBox key={message.id} thread={thread} talk={talk} withCode />
        );
      })}
      {children}
    </div>
  );
}
