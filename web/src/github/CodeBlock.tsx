import { useMemo, useState, type ReactNode } from "react";
import { renderPiece, useColours } from "../changes/code.js";
import type { ChangeLine } from "../changes/lines.js";

/** Names people write after a fence, as the file endings the highlighter knows. */
const ENDINGS: Record<string, string> = {
  typescript: "ts",
  javascript: "js",
  python: "py",
  rust: "rs",
  shell: "sh",
  zsh: "sh",
  console: "sh",
  golang: "go",
  csharp: "cs",
  "c++": "cpp",
  kotlin: "kt",
  ruby: "rb",
};

const diffKind = (line: string): ChangeLine["kind"] =>
  line.startsWith("+")
    ? "add"
    : line.startsWith("-")
      ? "remove"
      : line.startsWith("@@")
        ? "hunk"
        : "context";

function Lines({ code, language }: { code: string; language: string }) {
  const rows = useMemo(
    () =>
      code.split("\n").map((text, index): ChangeLine => {
        const kind =
          language === "diff" ? diffKind(text) : language === "suggestion" ? "add" : "context";
        return { kind, old: null, new: index + 1, text };
      }),
    [code, language],
  );
  // The highlighter of the Changes view, which works off the page's thread.
  const colours = useColours(`code.${ENDINGS[language] ?? language}`, rows, code);
  return rows.map((row, index) => (
    <span key={index} data-kind={row.kind}>
      {colours?.[index]?.map(renderPiece) ?? row.text}
      {index < rows.length - 1 ? "\n" : null}
    </span>
  ));
}

/** A code block with a copy button. `children` is what to show where the block has no language. */
export function CodeBlock(props: { code: string; language?: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const { language } = props;
  const code = props.code.replace(/\n$/, "");
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <div className="gh-md-code">
      {language === "suggestion" && <div className="gh-md-code-title">Suggested change</div>}
      <div className="gh-md-code-body">
        <button type="button" aria-label={copied ? "Copied code" : "Copy code"} onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
        <pre tabIndex={0}>
          {language ? (
            <code>
              <Lines code={code} language={language} />
            </code>
          ) : (
            props.children
          )}
        </pre>
      </div>
    </div>
  );
}
