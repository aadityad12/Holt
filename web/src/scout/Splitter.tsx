import { useRef, type KeyboardEvent, type PointerEvent } from "react";

const STEP = 0.03;
const clamp = (share: number) => Math.min(0.8, Math.max(0.2, share));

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
  onShare: (share: number) => void;
}) {
  const dragging = useRef(false);
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!dragging.current || box === undefined) return;
    onShare(
      clamp(
        across
          ? (event.clientX - box.left) / Math.max(1, box.width)
          : (event.clientY - box.top) / Math.max(1, box.height),
      ),
    );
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
      onPointerDown={(event) => {
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={move}
      onPointerUp={() => (dragging.current = false)}
      onPointerCancel={() => (dragging.current = false)}
      onKeyDown={(event: KeyboardEvent) => {
        const by = {
          [across ? "ArrowLeft" : "ArrowUp"]: -STEP,
          [across ? "ArrowRight" : "ArrowDown"]: STEP,
        }[event.key];
        if (by === undefined) return;
        event.preventDefault();
        onShare(clamp(share + by));
      }}
    />
  );
}
