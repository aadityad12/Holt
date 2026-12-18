/** A unified diff as lines of text, coloured by their first character. Nothing is parsed as HTML. */
export function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="chat-diff" aria-label="Diff">
      {diff.split("\n").map((line, index) => {
        const kind = /^(\+\+\+|---)/.test(line)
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
          <code key={index} className={`chat-diff-line chat-diff-${kind}`}>
            {line}
            {"\n"}
          </code>
        );
      })}
    </pre>
  );
}
