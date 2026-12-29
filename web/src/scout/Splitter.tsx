import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";

const STEP = 0.03;
const clamp = (share: number) => Math.min(0.8, Math.max(0.2, share));

/** For the box around both panes, whose style sheet makes its columns or rows of it. */
export const shareStyle = (share: number) => ({ "--share": share }) as CSSProperties;

/** The line between two panes, moved with the pointer or the arrow keys. */
export function Splitter({
  label,
  share,
  across,
  onShare,
}: {
  label: string;
  /** Of the pane before it. */
  share: number;
  /** Whether the panes are beside each other, and not one above the other. */
  across: boolean;
  /** Told when the line comes to rest, and not on the way. */
  onShare: (share: number) => void;
}) {
  /** How far from the edge of the line it was caught. Null while it is not held. */
  const held = useRef<number | null>(null);
  const start = across ? "left" : "top";

  /** Where the line is. The style sheet keeps both panes usable, so it can stop before `share`. */
  const shown = (line: HTMLElement): number => {
    const box = line.parentElement!.getBoundingClientRect();
    const size = across ? box.width : box.height;
    if (size === 0) return share;
    return clamp((line.getBoundingClientRect()[start] - box[start]) / size);
  };
  // Straight to the page: a long conversation need not be drawn again for every step.
  const put = (line: HTMLElement, next: number) =>
    line.parentElement!.style.setProperty("--share", String(clamp(next)));

  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (held.current === null) return;
    const line = event.currentTarget;
    const box = line.parentElement!.getBoundingClientRect();
    const at = (across ? event.clientX : event.clientY) - held.current - box[start];
    put(line, at / Math.max(1, across ? box.width : box.height));
  };
  const release = (event: PointerEvent<HTMLDivElement>) => {
    if (held.current === null) return;
    held.current = null;
    onShare(shown(event.currentTarget));
  };
  return (
    <div
      className="bench-splitter"
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={across ? "vertical" : "horizontal"}
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(share * 100)}
      onFocus={({ currentTarget }) =>
        // The window may have moved it since.
        currentTarget.setAttribute("aria-valuenow", String(Math.round(shown(currentTarget) * 100)))
      }
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const line = event.currentTarget;
        held.current =
          (across ? event.clientX : event.clientY) - line.getBoundingClientRect()[start];
        line.setPointerCapture(event.pointerId);
      }}
      // Selects nothing and leaves the focus where it is. Not above: a menu that is open closes
      // with the mouse event, which would not come then.
      onMouseDown={(event) => event.preventDefault()}
      onPointerMove={move}
      onPointerUp={release}
      onLostPointerCapture={release}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const by = {
          [across ? "ArrowLeft" : "ArrowUp"]: -STEP,
          [across ? "ArrowRight" : "ArrowDown"]: STEP,
        }[event.key];
        if (by === undefined) return;
        event.preventDefault();
        const line = event.currentTarget;
        put(line, shown(line) + by);
        onShare(shown(line));
      }}
    />
  );
}
