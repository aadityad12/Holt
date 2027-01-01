import { useCallback, useEffect, useState } from "react";
import { ApiResponseError, UnauthorizedError } from "./api.js";
import { startVisibilityInterval } from "./use-visibility-poll.js";

const REREAD_MS = 120_000;

/** Reads something from GitHub again and again while it is shown. */
export function useReading<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onUnauthorized: () => void,
): { value: T | null; error: string; again: () => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      void read(controller.signal).then(
        (found) => {
          if (controller.signal.aborted) return;
          setValue(found);
          setError("");
        },
        (failure: unknown) => {
          if (controller.signal.aborted) return;
          if (failure instanceof UnauthorizedError) onUnauthorized();
          else {
            setError(
              failure instanceof ApiResponseError && failure.detail
                ? failure.detail
                : "GitHub could not be read.",
            );
          }
        },
      );
    load();
    const stop = startVisibilityInterval(load, REREAD_MS);
    return () => {
      stop();
      controller.abort();
    };
  }, [read, onUnauthorized, attempt]);
  const again = useCallback(() => setAttempt((count) => count + 1), []);
  return { value, error, again };
}
