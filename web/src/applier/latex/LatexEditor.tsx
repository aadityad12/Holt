import { useImperativeHandle, useRef, type KeyboardEvent, type Ref } from "react";

export interface LatexEditorHandle {
  /** Puts the cursor in a line, selects it and brings it into view. */
  goToLine: (line: number) => void;
  hasFocus: () => boolean;
}

/**
 * A plain text editor with line numbers. The numbers sit on a hidden copy of the text behind
 * the text area, which wraps the same way, so they stay right for long lines on a phone.
 */
export function LatexEditor({
  ref,
  value,
  label,
  errorLine = null,
  readOnly = false,
  onChange,
  onCompile,
}: {
  ref?: Ref<LatexEditorHandle>;
  value: string;
  label: string;
  errorLine?: number | null;
  readOnly?: boolean;
  onChange: (value: string) => void;
  onCompile?: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const lines = value.split("\n");

  useImperativeHandle(ref, () => ({
    hasFocus: () => document.activeElement === area.current,
    goToLine: (line) => {
      const text = area.current;
      if (text === null) return;
      const all = text.value.split("\n");
      const index = Math.min(Math.max(line, 1), all.length) - 1;
      const start = all.slice(0, index).reduce((sum, entry) => sum + entry.length + 1, 0);
      text.focus({ preventScroll: true });
      text.setSelectionRange(start, start + (all[index]?.length ?? 0));
      const row = copy.current?.children[index];
      if (frame.current !== null && row instanceof HTMLElement) {
        frame.current.scrollTop = row.offsetTop - frame.current.clientHeight / 3;
      }
    },
  }));

  const keyDown = (event: KeyboardEvent): void => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && onCompile !== undefined) {
      event.preventDefault();
      onCompile();
    }
  };

  return (
    <div
      className="latex-editor"
      ref={frame}
      style={{ ["--latex-digits" as string]: Math.max(2, String(lines.length).length) }}
    >
      <div className="latex-text">
        <div className="latex-lines" aria-hidden="true" ref={copy}>
          {lines.map((line, index) => (
            <div key={index} data-error={index + 1 === errorLine ? "true" : undefined}>
              {line === "" ? "\u200b" : line}
            </div>
          ))}
        </div>
        <textarea
          ref={area}
          aria-label={label}
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={keyDown}
        />
      </div>
    </div>
  );
}
