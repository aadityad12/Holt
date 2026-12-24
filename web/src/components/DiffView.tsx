/** A unified diff as lines of text, coloured by their first character. Nothing is parsed as HTML. */
export function DiffView({ diff, label = "Diff" }: { diff: string; label?: string }) {
  return (
    <pre className="chat-diff" tabIndex={0} aria-label={label}>
      {diff.split("\n").map((line, index, lines) => {
        // The two lines that name the file, which a request's card shows above.
        const file =
          index < 2 &&
          lines[0]?.startsWith("--- ") === true &&
          lines[1]?.startsWith("+++ ") === true;
        const kind = /^(\+\+\+ |--- |diff --git )/.test(line)
          ? "head"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "del"
              : line.startsWith("@@")
                ? "hunk"
                : "ctx";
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
}
