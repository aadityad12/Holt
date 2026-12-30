import type { PullDetailResponse, PullFile, PullMessage } from "@holt/shared";
import { useCallback, useMemo, useState } from "react";
import { CodeLines } from "../changes/Changes.js";
import { diffLines, type ChangeLine } from "../changes/lines.js";
import { ThreadBox, threadsOf, type Talk, type Thread } from "../github/Conversation.js";
import "./pulls.css";

/** Whether a line of the diff is the one a thread is about. */
function isAt({ code }: PullMessage, line: ChangeLine): boolean {
  if (code === null || code.line === null || line.kind === "hunk" || line.kind === "note") {
    return false;
  }
  return code.side === "new"
    ? line.new === code.line
    : line.old === code.line && line.kind !== "add";
}

function FileBox({
  file,
  threads,
  talk,
}: {
  file: PullFile;
  threads: readonly Thread[];
  talk: Talk;
}) {
  const [open, setOpen] = useState(threads.length > 0);
  const lines = useMemo(() => diffLines(file.patch ?? ""), [file.patch]);
  const { placed, loose } = useMemo(() => {
    const placed = threads.filter(([first]) => lines.some((line) => isAt(first, line)));
    return { placed, loose: threads.filter((thread) => !placed.includes(thread)) };
  }, [threads, lines]);
  const after = useCallback(
    (line: ChangeLine) =>
      placed
        .filter(([first]) => isAt(first, line))
        .map((thread) => <ThreadBox key={thread[0].id} thread={thread} talk={talk} />),
    [placed, talk],
  );
  const count = threads.reduce((total, thread) => total + thread.length, 0);
  return (
    <li className="changes-file">
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="changes-file-row">
          <span className="changes-file-path">
            {file.old_path === null ? null : (
              <>
                <bdi>{file.old_path}</bdi> →{" "}
              </>
            )}
            <bdi>{file.path}</bdi>
          </span>
          {count === 0 ? null : (
            <span className="pull-file-comments">
              {count === 1 ? "1 comment" : `${count} comments`}
            </span>
          )}
          <span className="changes-counts">
            <span className="changes-added">+{file.added}</span>{" "}
            <span className="changes-removed">−{file.removed}</span>
          </span>
        </summary>
        {open ? (
          <>
            {loose.length === 0 ? null : (
              <div className="pull-loose">
                <p className="field-hint">These lines have changed since:</p>
                {loose.map((thread) => (
                  <ThreadBox key={thread[0].id} thread={thread} talk={talk} withCode />
                ))}
              </div>
            )}
            {lines.length === 0 ? (
              <p className="changes-message">
                {file.patch === null ? "This file cannot be shown here." : "No lines changed."}
              </p>
            ) : (
              <CodeLines path={file.path} lines={lines} label="Diff" after={after} />
            )}
          </>
        ) : null}
      </details>
    </li>
  );
}

/** The changed files with the comments below the lines they are about. */
export function PullFiles({ detail, talk }: { detail: PullDetailResponse; talk: Talk }) {
  const { files, files_cut: cut, messages } = detail;
  const threads = useMemo(() => threadsOf(messages), [messages]);
  const byFile = useMemo(
    () =>
      new Map(
        (files ?? []).map((file) => [
          file.path,
          threads.filter(([{ code }]) => code?.path === file.path),
        ]),
      ),
    [files, threads],
  );
  const gone = threads.filter(([{ code }]) => code !== null && !byFile.has(code.path));
  if (files === null && threads.length === 0 && detail.pull.checked_at === null) return null;
  return (
    <section className="pull-code" aria-label="Files changed">
      {files === null ? (
        <p className="field-hint">The code could not be read from GitHub.</p>
      ) : (
        <ul className="changes-files pull-files" aria-label="Changed files">
          {files.map((file) => (
            <FileBox
              key={file.path}
              file={file}
              threads={byFile.get(file.path) ?? []}
              talk={talk}
            />
          ))}
        </ul>
      )}
      {cut ? <p className="field-hint">More files are on GitHub.</p> : null}
      {gone.length === 0 ? null : (
        <>
          {files === null ? null : <h3>On code that is no longer in it</h3>}
          {gone.map((thread) => (
            <div key={thread[0].id} className="pull-gone">
              <ThreadBox thread={thread} talk={talk} withCode />
            </div>
          ))}
        </>
      )}
    </section>
  );
}
