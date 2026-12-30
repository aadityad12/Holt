import { memo } from "react";

/** A unified diff as lines of text, coloured by their first character. Nothing is parsed as HTML. */
export const DiffView = memo(function DiffView({
  diff,
  label = "Diff",
}: {
  diff: string;
  label?: string;
}) {
  const lines = diff.split("\n");
  let inHunk = false;
  return (
    <pre className="chat-diff" tabIndex={0} aria-label={label}>
      {lines.map((line, index) => {
        // The two lines that name the file, which a request's card shows above.
        const file =
          index < 2 &&
          lines[0]?.startsWith("--- ") === true &&
          lines[1]?.startsWith("+++ ") === true;
        let kind: "head" | "hunk" | "add" | "del" | "ctx";
        if (line.startsWith("diff --git ")) {
          inHunk = false;
          kind = "head";
        } else if (line.startsWith("@@")) {
          inHunk = true;
          kind = "hunk";
        } else if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- "))) {
          kind = "head";
        } else if (line.startsWith("+")) {
          kind = "add";
        } else if (line.startsWith("-")) {
          kind = "del";
        } else {
          kind = "ctx";
        }
        return (
          // The diff does not change once shown, so the position is the identity.
          <code
            key={index}
            className={`chat-diff-line chat-diff-${kind}${file ? " chat-diff-file" : ""}`}
          >
            {line}
            {"\n"}
          </code>
        );
      })}
    </pre>
  );
});
