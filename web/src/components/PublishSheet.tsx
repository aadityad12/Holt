/**
 * Publish: shows what would be sent from a session's clone, takes the pull
 * request's title and text, checks them with the scout's checker as they are
 * typed, and, after one more look at the exact commands, sends them. Nothing is
 * rendered as HTML: the diff, the commits and the text are literal text.
 */
import type { PublishPreview, PublishResponse } from "@holt/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { checkPublishText, fetchPublishPreview, postPublish } from "../api/publish.js";
import { readPublishDraft, savePublishDraft } from "../publish-draft.js";
import { DiffView } from "./DiffView.js";
import { CheckIcon } from "./icons.js";

/** How long the owner stops typing before the text is checked. */
const CHECK_DELAY_MS = 300;
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 60_000;

export type PublishState = "unknown" | "ready" | "blocked";

export interface PublishSheetProps {
  sessionId: string;
  onClose: () => void;
  onUnauthorized: () => void;
  /** What the preview found, so the button that opened this can say so. */
  onState?: (state: PublishState) => void;
  /** Called once publishing or pushing succeeds so callers can refresh pull request state. */
  onPublished?: () => void;
}

type Loaded =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; preview: PublishPreview };

type Check =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "done"; ok: boolean; problems: readonly string[] }
  | { kind: "error"; message: string };

type Sent =
  | { kind: "none" }
  | { kind: "confirm" }
  | { kind: "sending" }
  | {
      kind: "failed";
      message: string;
      problems: readonly string[];
      stale: boolean;
      needsReload: boolean;
    }
  | { kind: "done"; result: PublishResponse };

/**
 * Characters that change how text reads without showing (direction marks and
 * isolates, zero-width marks) are written out, so what is read is what is sent.
 */
const HIDDEN = new RegExp(
  // eslint-disable-next-line no-control-regex
  "[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]",
  "g",
);

export function showHidden(text: string): string {
  return text.replace(
    HIDDEN,
    (character) => `<U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

/** An `https://github.com/...` address and nothing else, or undefined. */
export function safeGithubUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname === "github.com" &&
      url.username === "" &&
      url.password === ""
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiResponseError && error.detail) return error.detail;
  return error instanceof Error ? error.message : fallback;
}

function Lines({ text, label }: { text: string; label: string }) {
  return (
    <pre className="publish-pre" tabIndex={0} aria-label={label}>
      <code>{showHidden(text)}</code>
    </pre>
  );
}

/** The length of a text, once it comes near its limit. */
function Count({ length, limit }: { length: number; limit: number }) {
  return length < limit * 0.8 ? null : (
    <p className="publish-count">
      {length} of {limit} characters
    </p>
  );
}

export function PublishSheet({
  sessionId,
  onClose,
  onUnauthorized,
  onState,
  onPublished,
}: PublishSheetProps) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [reloadCount, setReloadCount] = useState(0);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [attested, setAttested] = useState(false);
  const [diffRead, setDiffRead] = useState(false);
  const [check, setCheck] = useState<Check>({ kind: "idle" });
  const [sent, setSent] = useState<Sent>({ kind: "none" });
  const view = useRef(new AbortController());
  const sequence = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    view.current = controller;
    setLoaded({ kind: "loading" });
    void fetchPublishPreview(sessionId, { signal: controller.signal, onUnauthorized }).then(
      (preview) => {
        if (controller.signal.aborted) return;
        setLoaded({ kind: "ready", preview });
        if (preview.pull !== undefined) {
          savePublishDraft(sessionId, preview, null);
          setTitle("");
          setBody("");
        } else {
          const draft = readPublishDraft(sessionId, preview);
          setTitle(draft.title);
          setBody(draft.body);
        }
        onState?.(preview.ready ? "ready" : "blocked");
      },
      (error: unknown) => {
        if (controller.signal.aborted || error instanceof UnauthorizedError) return;
        setLoaded({ kind: "error", message: messageOf(error, "Unable to read the clone.") });
      },
    );
    return () => controller.abort();
    // `onState` and `onUnauthorized` may change on every render of the parent.
  }, [sessionId, reloadCount]);

  const preview = loaded.kind === "ready" ? loaded.preview : undefined;
  const shownDiff = useMemo(
    () => (preview === undefined ? "" : showHidden(preview.diff)),
    [preview],
  );
  const pendingDraft = useRef<{ preview: PublishPreview; title: string; body: string } | null>(
    null,
  );
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (draftTimer.current !== undefined) {
        clearTimeout(draftTimer.current);
        draftTimer.current = undefined;
      }
      if (pendingDraft.current !== null) {
        const { preview: p, title: t, body: b } = pendingDraft.current;
        pendingDraft.current = null;
        savePublishDraft(sessionId, p, { title: t, body: b });
      }
    },
    [sessionId],
  );
  const text = `${title}\u0000${body}`;

  // The live text check, once the owner stops typing.
  useEffect(() => {
    if (
      preview === undefined ||
      preview.pull !== undefined ||
      sent.kind === "done" ||
      sent.kind === "sending"
    )
      return;
    if (title === "" && body === "") {
      setCheck({ kind: "idle" });
      return;
    }
    const mine = ++sequence.current;
    setCheck({ kind: "checking" });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void checkPublishText(
        { session_id: sessionId, title, body },
        { signal: controller.signal, onUnauthorized },
      ).then(
        (result) => {
          if (mine === sequence.current) {
            setCheck({ kind: "done", ok: result.ok, problems: result.problems });
          }
        },
        (error: unknown) => {
          if (mine !== sequence.current || controller.signal.aborted) return;
          if (error instanceof UnauthorizedError) return;
          setCheck({ kind: "error", message: messageOf(error, "The text could not be checked.") });
        },
      );
    }, CHECK_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `text` stands for `title` and `body`.
  }, [text, preview === undefined]);

  if (loaded.kind === "loading") {
    return (
      <div className="card publish-sheet" aria-busy="true">
        <h2>Publish</h2>
        <p className="page-lead">Reading the clone…</p>
      </div>
    );
  }
  if (loaded.kind === "error") {
    return (
      <div className="card publish-sheet">
        <h2>Publish</h2>
        <p className="error-text" role="alert">
          {loaded.message}
        </p>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  const { preview: found } = loaded;
  const disclosureMissing =
    found.disclosure !== null && !body.includes(found.disclosure) ? found.disclosure : null;
  const checked = check.kind === "done" && check.ok;
  const reasons: string[] = [];
  if (!found.ready) reasons.push("the clone is not ready (see above)");
  const { pull } = found;
  if (pull === undefined && title.trim() === "") reasons.push("the title is empty");
  if (pull === undefined && body.trim() === "") reasons.push("the text is empty");
  if (disclosureMissing !== null) reasons.push("the text must keep the disclosure sentence");
  if (found.diff_truncated && !diffRead)
    reasons.push("tick that you have reviewed the full change");
  if (found.requires_attestation && !attested) reasons.push('tick "I wrote this text myself"');
  if (pull === undefined && !checked) reasons.push("the text check has not passed");
  const canReview = reasons.length === 0 && found.head !== null;
  // What is shown to be sent is what is sent: from Review on, the text and the ticks
  // stay as they are, and "Back" is the way to change them.
  const locked = sent.kind !== "none";

  const write = (next: { title?: string; body?: string }): void => {
    const draft = { title, body, ...next };
    setTitle(draft.title);
    setBody(draft.body);
    pendingDraft.current = { preview: found, ...draft };
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      draftTimer.current = undefined;
      if (pendingDraft.current !== null) {
        const { preview: p, title: t, body: b } = pendingDraft.current;
        pendingDraft.current = null;
        savePublishDraft(sessionId, p, { title: t, body: b });
      }
    }, 250);
  };

  const send = (): void => {
    if (found.head === null) return;
    clearTimeout(draftTimer.current);
    draftTimer.current = undefined;
    pendingDraft.current = null;
    setSent({ kind: "sending" });
    void postPublish(
      {
        session_id: sessionId,
        title: pull !== undefined ? "" : title,
        body: pull !== undefined ? "" : body,
        head: found.head,
        ...(found.requires_attestation ? { attested } : {}),
      },
      { onUnauthorized },
    ).then(
      (result) => {
        savePublishDraft(sessionId, found, null);
        setSent({ kind: "done", result });
        onPublished?.();
      },
      (error: unknown) => {
        if (error instanceof UnauthorizedError) return;
        setSent({
          kind: "failed",
          message: messageOf(error, "Publishing failed."),
          problems: error instanceof ApiResponseError ? error.problems : [],
          stale: error instanceof ApiResponseError && error.status === 403,
          needsReload: error instanceof ApiResponseError && error.status === 409,
        });
      },
    );
  };

  const reload = (): void => {
    setSent({ kind: "none" });
    setDiffRead(false);
    setReloadCount((n) => n + 1);
  };

  const addDisclosure = (): void => {
    if (found.disclosure === null) return;
    write({ body: `${body.trimEnd()}${body.trim() === "" ? "" : "\n\n"}${found.disclosure}` });
  };

  const pullUrl = pull === undefined ? undefined : safeGithubUrl(pull.url);
  const url = sent.kind === "done" ? safeGithubUrl(sent.result.pr_url) : undefined;

  return (
    <div className="card publish-sheet">
      <div className="publish-head">
        <h2>{pull === undefined ? "Publish" : `Push to pull request #${pull.number}`}</h2>
        <span className="publish-state" data-ready={found.ready} role="status">
          {found.ready ? "Ready" : "Blocked"}
        </span>
        <button type="button" className="btn-secondary" onClick={onClose}>
          Close
        </button>
      </div>

      {found.blockers.length === 0 ? null : (
        <div className="work-notice" role="alert">
          <p>Publishing is not possible yet:</p>
          <ul>
            {found.blockers.map((blocker, index) => (
              <li key={index}>{showHidden(blocker)}</li>
            ))}
          </ul>
        </div>
      )}

      {/* What the owner writes, and beside it the change it is about. */}
      <div className="publish-columns">
        <div>
          {found.pr_facts.length === 0 ? null : (
            <section aria-label="Facts for your pull request">
              <h3>Facts for your pull request</h3>
              <ul>
                {found.pr_facts.map((fact, index) => (
                  <li key={index}>{showHidden(fact)}</li>
                ))}
              </ul>
            </section>
          )}
          {pull !== undefined ? (
            <section aria-label="Pull request">
              <h3>{showHidden(pull.title)}</h3>
              <p>
                It is open already, so its title and text stay as they are. The commits below are
                added to it.
              </p>
              {pullUrl === undefined ? null : (
                <p>
                  <a href={pullUrl} target="_blank" rel="noopener noreferrer">
                    {pullUrl}
                  </a>
                </p>
              )}
            </section>
          ) : (
            <section aria-label="Pull request text" className="publish-text">
              <h3>Pull request</h3>
              <label htmlFor="publish-title">Title</label>
              <input
                id="publish-title"
                value={title}
                maxLength={MAX_TITLE_CHARS}
                disabled={locked}
                autoComplete="off"
                spellCheck
                onChange={(event) => write({ title: event.target.value })}
              />
              <Count length={title.length} limit={MAX_TITLE_CHARS} />
              <label htmlFor="publish-body">Text</label>
              <textarea
                id="publish-body"
                rows={10}
                value={body}
                maxLength={MAX_BODY_CHARS}
                disabled={locked}
                spellCheck
                onChange={(event) => write({ body: event.target.value })}
              />
              <Count length={body.length} limit={MAX_BODY_CHARS} />
              {found.disclosure === null ? null : (
                <div
                  className={disclosureMissing === null ? "publish-disclosure" : "work-notice"}
                  data-testid="disclosure"
                >
                  <p>
                    This project asks for an AI-use disclosure. The text must keep this sentence:
                  </p>
                  <blockquote>{found.disclosure}</blockquote>
                  {disclosureMissing === null ? (
                    <p className="publish-ok">
                      <CheckIcon />
                      The sentence is in the text.
                    </p>
                  ) : (
                    <>
                      <p role="alert">The sentence is missing from the text.</p>
                      <button type="button" className="btn-secondary" onClick={addDisclosure}>
                        Add the sentence
                      </button>
                    </>
                  )}
                </div>
              )}
              {found.disclosure_note === null ||
              found.disclosure_note === found.disclosure ? null : (
                <p className="publish-count">Policy note: {found.disclosure_note}</p>
              )}
              {found.requires_attestation ? (
                <label className="publish-attest">
                  <input
                    type="checkbox"
                    checked={attested}
                    disabled={locked}
                    onChange={(event) => setAttested(event.target.checked)}
                  />{" "}
                  I wrote this text myself
                </label>
              ) : null}

              <div aria-live="polite" className="publish-check">
                {check.kind === "checking" ? <p>Checking the text…</p> : null}
                {check.kind === "error" ? (
                  <p className="error-text" role="alert">
                    {check.message}
                  </p>
                ) : null}
                {check.kind === "done" && check.ok ? (
                  <p className="publish-ok">
                    <CheckIcon />
                    The text check passed.
                  </p>
                ) : null}
                {check.kind === "done" && !check.ok ? (
                  <div className="error-text" role="alert">
                    <p>The text check found:</p>
                    <ul>
                      {check.problems.map((problem, index) => (
                        <li key={index}>{problem}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </section>
          )}
        </div>
        <section aria-label="What will be sent" className="publish-changes">
          <h3>Branch</h3>
          <p className="publish-branch">
            <code>{showHidden(found.branch ?? "(none)")}</code> into{" "}
            <code>{showHidden(found.base ?? "(unknown)")}</code> of <code>{found.repo}</code>
          </p>
          <h3>Commits</h3>
          {found.commits.length === 0 ? (
            <p>No commits beyond the base.</p>
          ) : (
            <Lines text={found.commits.join("\n")} label="Commits" />
          )}
          {found.authors.length === 0 ? null : (
            <p className="publish-count">
              Written by: <code>{showHidden(found.authors.join(", "))}</code>
            </p>
          )}
          <h3>Changes</h3>
          <Lines text={found.diff_stat} label="Diff stat" />
          <DiffView diff={shownDiff} label="Full diff" />
          {found.diff_truncated ? (
            <div className="work-notice" role="note">
              <p>
                The diff is longer than can be shown here and was cut. Read the rest in the owner
                shell before you publish.
              </p>
              <label className="publish-attest">
                <input
                  type="checkbox"
                  checked={diffRead}
                  disabled={locked}
                  onChange={(event) => setDiffRead(event.target.checked)}
                />{" "}
                I understand the diff preview is truncated and have reviewed the full change
              </label>
            </div>
          ) : null}
        </section>
      </div>

      <div className="publish-foot">
        {sent.kind === "none" ? (
          <div className="publish-buttons">
            {canReview ? null : (
              <p className="publish-count" data-testid="publish-reasons">
                Not yet: {reasons.join("; ")}.
              </p>
            )}
            <button
              type="button"
              className="btn-primary"
              disabled={!canReview}
              onClick={() => setSent({ kind: "confirm" })}
            >
              {pull === undefined ? "Review and publish" : "Review and push"}
            </button>
          </div>
        ) : null}
        {sent.kind === "confirm" || sent.kind === "sending" || sent.kind === "failed" ? (
          <section aria-label="Confirm publishing" className="publish-confirm">
            <h3>These commands will run as you</h3>
            <Lines text={found.commands.join("\n")} label="Commands" />
            {sent.kind === "failed" ? (
              <div className="error-text" role="alert">
                <p>{sent.message}</p>
                {sent.problems.length === 0 ? null : (
                  <ul>
                    {sent.problems.map((problem, index) => (
                      <li key={index}>{problem}</li>
                    ))}
                  </ul>
                )}
                {sent.stale ? (
                  <p>
                    Make a code on the box with <code>sudo -u holt holt-admin pair</code>, then{" "}
                    <a href="/pair">pair this browser again</a>.
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="publish-buttons">
              <p>
                The commit <code>{found.head?.slice(0, 12)}</code> you reviewed is pushed to your
                fork{" "}
                {pull === undefined
                  ? "and a pull request is opened with the title and text above."
                  : `and shows up on pull request #${pull.number}.`}{" "}
                Nothing is ever force pushed.
              </p>
              {sent.kind === "sending" ? <p role="status">Publishing…</p> : null}
              <button
                type="button"
                className="btn-secondary"
                disabled={sent.kind === "sending"}
                onClick={() => setSent({ kind: "none" })}
              >
                Back
              </button>
              {sent.kind === "failed" && sent.needsReload ? (
                <button type="button" className="btn-primary" onClick={reload}>
                  Reload preview
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={sent.kind === "sending" || !canReview}
                  onClick={send}
                >
                  {sent.kind === "failed"
                    ? "Try again"
                    : pull === undefined
                      ? "Publish now"
                      : "Push now"}
                </button>
              )}
            </div>
          </section>
        ) : null}
        {sent.kind === "done" ? (
          <div role="status" className="publish-done">
            <p>
              {pull === undefined
                ? "The pull request is open."
                : "The commits are on the pull request."}
            </p>
            {url === undefined ? (
              <p>Look for it on GitHub: it was not given a safe address.</p>
            ) : (
              <p>
                <a href={url} target="_blank" rel="noopener noreferrer">
                  {url}
                </a>
              </p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
