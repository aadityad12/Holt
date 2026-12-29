import { pickAvailabilitySchema, type PickAvailability } from "@holt/shared";
import { useEffect, useState } from "react";
import { ApiResponseError, fetchAvailability } from "./api.js";
import { canonicalItemKey } from "./pick-helpers.js";
import { startVisibilityInterval } from "./use-visibility-poll.js";

const REFRESH_MS = 10 * 60_000;
const NONE: ReadonlyMap<string, PickAvailability> = new Map();

/**
 * What GitHub says of the picks' issues, by canonical key, or of one item's. A list that cannot
 * be checked is shown as it is: the server checks again before any work starts.
 */
export function useAvailability(
  enabled: boolean,
  slug?: string,
): ReadonlyMap<string, PickAvailability> {
  const [found, setFound] = useState(NONE);
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const load = (): void => {
      void fetchAvailability(slug, { signal: controller.signal }).then(
        ({ items }) => {
          if (controller.signal.aborted) return;
          setFound(new Map(items.map((entry) => [canonicalItemKey(entry.key), entry])));
        },
        () => undefined,
      );
    };
    load();
    const stopPoll = startVisibilityInterval(load, REFRESH_MS);
    return () => {
      controller.abort();
      stopPoll();
    };
  }, [enabled, slug]);
  return found;
}

/** Why a start was refused, when it is only that the issue may no longer be free. */
export function refusedAvailability(error: unknown): PickAvailability | undefined {
  if (!(error instanceof ApiResponseError) || error.status !== 409) return undefined;
  const body = error.body as { availability?: unknown } | null | undefined;
  const parsed = pickAvailabilitySchema.safeParse(body?.availability);
  return parsed.success ? parsed.data : undefined;
}
