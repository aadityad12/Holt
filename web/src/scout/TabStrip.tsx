import { useEffect, useRef, type ReactNode } from "react";

/** A row of tabs that scrolls sideways when they do not all fit. The chosen one stays in sight. */
export function TabStrip({ active, children }: { active: string; children: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = strip.current;
    if (box === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const tab = box.querySelector('.code-tab[data-active="true"]')?.getBoundingClientRect();
      if (tab === undefined) return;
      // What stays at the left edge covers what scrolls under it.
      const covered = box.querySelector(".code-tree-toggle")?.clientWidth ?? 0;
      const { left, right } = box.getBoundingClientRect();
      if (tab.left < left + covered) box.scrollLeft -= left + covered - tab.left;
      else if (tab.right > right) box.scrollLeft += tab.right - right;
    });
    // Tells of the size it has now too.
    observer.observe(box);
    return () => observer.disconnect();
  }, [active]);
  return (
    <div
      ref={strip}
      className="code-tabs"
      onWheel={({ deltaX, deltaY, deltaMode, currentTarget }) => {
        // A mouse has one wheel, and here is only one way to go.
        if (deltaX === 0) currentTarget.scrollLeft += deltaY * (deltaMode === 0 ? 1 : 16);
      }}
    >
      {children}
    </div>
  );
}
