/** What somebody wrote on GitHub. Its text is Markdown and goes through SafeMarkdown. */
import type { PullMessage } from "@holt/shared";
import { SafeMarkdown } from "../components/SafeMarkdown.js";
import { relativeTime } from "../relative-time.js";
import "./pulls.css";

const VERDICT = {
  approved: "approved it",
  changes: "asked for changes",
  comment: "reviewed it",
  dismissed: "reviewed it, and the review was dismissed",
};

/** One comment or review. `onQuote` puts it into the chat beside it. */
export function Message({
  message,
  onQuote,
}: {
  message: PullMessage;
  onQuote?: ((message: PullMessage) => void) | undefined;
}) {
  const name = message.by === null ? "Somebody" : `@${message.by}`;
  const head = (
    <>
      <strong>{name}</strong>{" "}
      {message.who === "you" ? "(you) " : message.who === "bot" ? "(bot) " : ""}
      {message.verdict === null ? "" : `${VERDICT[message.verdict]} `}
      <a href={message.url} target="_blank" rel="noopener noreferrer nofollow">
        {relativeTime(message.at)}
      </a>
    </>
  );
  const body =
    message.body.trim() === "" ? null : (
      <div className="pull-message-body">
        <SafeMarkdown>{message.body}</SafeMarkdown>
        {message.cut ? <p className="field-hint">The rest is on GitHub.</p> : null}
        {onQuote === undefined ? null : (
          <button type="button" className="message-quote" onClick={() => onQuote(message)}>
            Ask about this
          </button>
        )}
      </div>
    );
  // Bots write long and need no answer: their text is there when it is asked for.
  return message.who === "bot" && body !== null ? (
    <details className="pull-message">
      <summary>{head}</summary>
      {body}
    </details>
  ) : (
    <article className="pull-message" data-who={message.who}>
      <p className="pull-message-head">{head}</p>
      {body}
    </article>
  );
}
