/** The words of a pull request that is not sent yet, so that closing the sheet, or the browser
 * dropping the page, does not lose them. */
const key = (sessionId: string) => `holt:publish-draft:${sessionId}`;

export interface PublishText {
  title: string;
  body: string;
}

const same = (a: PublishText, b: PublishText) => a.title === b.title && a.body === b.body;

/** What the owner made of `written`. Once the agent has written another text, that one counts. */
export function readPublishDraft(sessionId: string, written: PublishText): PublishText {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(key(sessionId)) ?? "null") as {
      written: PublishText;
      title: unknown;
      body: unknown;
    } | null;
    if (
      kept !== null &&
      same(kept.written, written) &&
      typeof kept.title === "string" &&
      typeof kept.body === "string"
    )
      return { title: kept.title, body: kept.body };
  } catch {
    // Nothing that can be used was kept.
  }
  return written;
}

/** Keeps `text`; null once it is sent. */
export function savePublishDraft(
  sessionId: string,
  written: PublishText,
  text: PublishText | null,
): void {
  try {
    if (text === null) window.sessionStorage.removeItem(key(sessionId));
    else
      window.sessionStorage.setItem(
        key(sessionId),
        JSON.stringify({ written: { title: written.title, body: written.body }, ...text }),
      );
  } catch {
    // Without storage the sheet still works.
  }
}
