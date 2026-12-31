/** What a run left behind, shown as plain text: an agent wrote or caused all of it. */
import { DiffView } from "../components/DiffView.js";
import { plainText, plural } from "./format.js";

export interface FileDiff {
  path: string;
  added: number;
  removed: number;
  /** The hunks, without the lines that name the file. */
  text: string;
}

/** A unified diff by file. Text before the first `diff --git` is one part without a path. */
export function splitDiff(diff: string): FileDiff[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.trim() !== "")
    .map((part) => {
      const lines = part.replace(/\n$/, "").split("\n");
      const start = lines.findIndex((line) => line.startsWith("@@"));
      const head = start === -1 ? lines : lines.slice(0, start);
      const body = start === -1 ? [] : lines.slice(start);
      const named = (mark: string) =>
        head
          .find((line) => line.startsWith(mark))
          ?.slice(mark.length)
          .split("\t")[0];
      return {
        path: named("+++ b/") ?? named("--- a/") ?? / b\/(.*)$/.exec(lines[0]!)?.[1] ?? "",
        added: body.filter((line) => line.startsWith("+")).length,
        removed: body.filter((line) => line.startsWith("-")).length,
        // A file that was only renamed or is not text has no hunks: its head says so.
        text: (start === -1 ? head.filter((line) => !line.startsWith("diff --git ")) : body).join(
          "\n",
        ),
      };
    });
}

/** The changes, a part for each file. */
export function CodeView({ diff, isCut }: { diff: string; isCut: boolean }) {
  const files = splitDiff(plainText(diff));
  if (files.length === 0) return <p className="arena-quiet">No file was changed.</p>;
  return (
    <div className="arena-code-view">
      {isCut ? (
        <p className="arena-notice">Only the first part is shown. The rest was too long.</p>
      ) : null}
      {files.map((file, index) => (
        <details key={index} open>
          <summary>
            <span className="arena-code">{file.path === "" ? "Changes" : file.path}</span>
            <span className="arena-lines">
              <span data-kind="added">+{file.added}</span>{" "}
              <span data-kind="removed">−{file.removed}</span>
              <span className="visually-hidden">
                {plural(file.added, "line")} added, {file.removed} removed
              </span>
            </span>
          </summary>
          <DiffView diff={file.text} label={`Changes in ${file.path}`} />
        </details>
      ))}
    </div>
  );
}

/** Text as it was written, with its own line breaks. */
export function PlainText({ text, isCode = false }: { text: string; isCode?: boolean }) {
  return <pre className={isCode ? "arena-text arena-code" : "arena-text"}>{plainText(text)}</pre>;
}
