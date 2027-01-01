import { useEffect, useState } from "react";

interface ClockEntry {
  timer: ReturnType<typeof setInterval>;
  listeners: Set<(now: number) => void>;
}

const clocks = new Map<number, ClockEntry>();

/**
 * Current timestamp (`Date.now()`) updated every `intervalMs`, sharing one
 * interval across all mounted subscribers at the same cadence. Stops the timer
 * as soon as the last subscriber unmounts or becomes inactive.
 */
export function useSharedClock(active: boolean, intervalMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    let entry = clocks.get(intervalMs);
    if (entry === undefined) {
      const listeners = new Set<(now: number) => void>();
      const timer = setInterval(() => {
        const current = Date.now();
        for (const listener of listeners) listener(current);
      }, intervalMs);
      entry = { timer, listeners };
      clocks.set(intervalMs, entry);
    }
    entry.listeners.add(setNow);
    return () => {
      entry.listeners.delete(setNow);
      if (entry.listeners.size === 0) {
        clearInterval(entry.timer);
        clocks.delete(intervalMs);
      }
    };
  }, [active, intervalMs]);
  return now;
}
