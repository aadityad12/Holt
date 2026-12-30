import { useEffect, useRef } from "react";

/**
 * Runs `callback` every `intervalMs` while the tab is visible. Pauses when
 * `document.hidden` becomes true and invokes `callback` immediately on return.
 */
export function startVisibilityInterval(callback: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (timer !== undefined) return;
    timer = setInterval(callback, intervalMs);
  };
  const stop = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (document.hidden) {
      stop();
    } else {
      callback();
      start();
    }
  };
  if (typeof document === "undefined" || !document.hidden) {
    start();
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  return () => {
    stop();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
  };
}

/** Visibility-aware polling hook. Pass `intervalMs = null` to disable polling. */
export function useVisibilityPoll(callback: () => void, intervalMs: number | null): void {
  const latest = useRef(callback);
  latest.current = callback;
  useEffect(() => {
    if (intervalMs === null) return undefined;
    return startVisibilityInterval(() => latest.current(), intervalMs);
  }, [intervalMs]);
}
