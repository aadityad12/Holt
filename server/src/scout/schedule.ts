/** Runs `callback` once after `delayMs`. Returns a function that cancels it. */
export type Schedule = (callback: () => void, delayMs: number) => () => void;

/** A timer that does not keep the process alive. */
export const scheduleTimer: Schedule = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
};
