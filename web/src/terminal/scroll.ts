import type { MouseTrackingMode } from "./engine.js";

export interface TouchScrollBridgeOptions {
  /** Terminal container element where touch gestures begin. */
  container: HTMLElement;
  /** Element xterm listens to for wheel events (`.xterm-screen` / `.xterm`). */
  getWheelTarget: () => HTMLElement | null;
  /** Current xterm mouse tracking mode; `"none"` when mouse reporting is off. */
  getMouseTrackingMode: () => MouseTrackingMode;
  /** Fallback scroll for xterm's local buffer when mouse reporting is off. */
  scrollLines: (lines: number) => void;
  /** Vertical drag pixels per scroll step (default 24). */
  stepPx?: number;
  /** Minimum movement before a touch becomes a scroll instead of a tap (default 8). */
  dragThresholdPx?: number;
}

export interface TouchScrollBridge {
  dispose(): void;
}

const DEFAULT_STEP_PX = 24;
const DEFAULT_DRAG_THRESHOLD_PX = 8;
const FALLBACK_SCROLL_LINES = 3;
const DOM_DELTA_LINE = 1;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function findTouch(list: TouchList, id: number): Touch | undefined {
  for (let i = 0; i < list.length; i += 1) {
    const touch = list.item(i);
    if (touch !== null && touch.identifier === id) {
      return touch;
    }
  }
  return undefined;
}

function wheelCoords(
  target: HTMLElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: clientX, y: clientY };
  }
  const insetX = Math.min(1, rect.width / 2);
  const insetY = Math.min(1, rect.height / 2);
  return {
    x: clamp(clientX, rect.left + insetX, rect.right - insetX),
    y: clamp(clientY, rect.top + insetY, rect.bottom - insetY),
  };
}

/**
 * Turns single-finger vertical touch swipes on the terminal into wheel events
 * when mouse tracking is active (tmux `mouse on` or a mouse-aware TUI), or into
 * local `scrollLines` calls otherwise.
 *
 * Short taps below `dragThresholdPx` and multi-touch gestures (pinch zoom) pass
 * through untouched so tapping still focuses the terminal and opens the phone
 * keyboard.
 */
export function createTouchScrollBridge({
  container,
  getWheelTarget,
  getMouseTrackingMode,
  scrollLines,
  stepPx = DEFAULT_STEP_PX,
  dragThresholdPx = DEFAULT_DRAG_THRESHOLD_PX,
}: TouchScrollBridgeOptions): TouchScrollBridge {
  let touchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let accumulatedY = 0;
  let mode: "idle" | "pending" | "scroll" | "horizontal" = "idle";

  const reset = (): void => {
    touchId = null;
    accumulatedY = 0;
    mode = "idle";
  };

  const emitScrollStep = (scrollUp: boolean, clientX: number, clientY: number): void => {
    if (getMouseTrackingMode() !== "none") {
      const target = getWheelTarget();
      if (target !== null) {
        const coords = wheelCoords(target, clientX, clientY);
        const wheel = new WheelEvent("wheel", {
          deltaY: scrollUp ? -1 : 1,
          deltaMode: DOM_DELTA_LINE,
          clientX: coords.x,
          clientY: coords.y,
          bubbles: true,
          cancelable: true,
        });
        target.dispatchEvent(wheel);
        return;
      }
    }
    scrollLines(scrollUp ? -FALLBACK_SCROLL_LINES : FALLBACK_SCROLL_LINES);
  };

  const onTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const touch = event.touches.item(0);
    if (touch === null) {
      reset();
      return;
    }
    touchId = touch.identifier;
    startX = touch.clientX;
    startY = touch.clientY;
    lastY = touch.clientY;
    accumulatedY = 0;
    mode = "pending";
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (touchId === null || mode === "idle" || event.touches.length !== 1) {
      reset();
      return;
    }
    const touch = findTouch(event.touches, touchId);
    if (touch === undefined) {
      reset();
      return;
    }
    if (mode === "horizontal") {
      return;
    }
    if (mode === "pending") {
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dx) < dragThresholdPx && Math.abs(dy) < dragThresholdPx) {
        return;
      }
      if (Math.abs(dx) > Math.abs(dy)) {
        mode = "horizontal";
        return;
      }
      mode = "scroll";
      lastY = startY;
    }

    event.preventDefault();
    event.stopPropagation();

    accumulatedY += touch.clientY - lastY;
    lastY = touch.clientY;

    while (Math.abs(accumulatedY) >= stepPx) {
      // Natural touch scrolling: dragging finger down reveals older lines above (wheel up).
      const scrollUp = accumulatedY > 0;
      accumulatedY -= scrollUp ? stepPx : -stepPx;
      emitScrollStep(scrollUp, touch.clientX, touch.clientY);
    }
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (touchId === null) {
      return;
    }
    if (findTouch(event.touches, touchId) === undefined) {
      reset();
    }
  };

  container.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  container.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
  container.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
  container.addEventListener("touchcancel", onTouchEnd, { capture: true, passive: true });

  return {
    dispose: () => {
      container.removeEventListener("touchstart", onTouchStart, true);
      container.removeEventListener("touchmove", onTouchMove, true);
      container.removeEventListener("touchend", onTouchEnd, true);
      container.removeEventListener("touchcancel", onTouchEnd, true);
      reset();
    },
  };
}
