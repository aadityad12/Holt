import { useCallback, useEffect, useState, type RefObject } from "react";

/** A tap on the bar takes the selection away first, so the bar outlives it for a moment. */
const LINGER_MS = 400;

/**
 * What the reader has selected inside `root`, as `read` understands it, and a way to let go of
 * it. `read` answers undefined for a selection it has no use for.
 */
export function useHighlight<T>(
  root: RefObject<HTMLElement | null>,
  read: (range: Range, root: HTMLElement) => T | undefined,
): [T | undefined, () => void] {
  const [found, setFound] = useState<T>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const selection = document.getSelection();
      const range =
        selection === null || selection.isCollapsed || selection.rangeCount === 0
          ? undefined
          : selection.getRangeAt(0);
      const isInside =
        range !== undefined &&
        root.current !== null &&
        root.current.contains(range.commonAncestorContainer);
      const next = isInside ? read(range, root.current!) : undefined;
      if (next === undefined) timer = setTimeout(() => setFound(undefined), LINGER_MS);
      else setFound(next);
    };
    document.addEventListener("selectionchange", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      clearTimeout(timer);
    };
  }, [root, read]);
  const clear = useCallback(() => {
    document.getSelection()?.removeAllRanges();
    setFound(undefined);
  }, []);
  return [found, clear];
}

/** Offers to discuss what is selected. It stays in view while the page scrolls. */
export function HighlightBar({ text, onDiscuss }: { text: string; onDiscuss: () => void }) {
  return (
    <div
      className="applier-highlight-bar"
      role="group"
      aria-label="Highlighted text"
      // A press must not take the selection away.
      onMouseDown={(event) => event.preventDefault()}
    >
      <span className="applier-highlight-text">“{text.replace(/\s+/g, " ").trim()}”</span>
      <button type="button" className="btn-primary" onClick={onDiscuss}>
        Discuss
      </button>
    </div>
  );
}
