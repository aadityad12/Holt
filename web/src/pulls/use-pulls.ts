import type { PullDto, PullsResponse, PullTurn } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { fetchPulls, UnauthorizedError } from "../api.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";

const POLL_MS = 60_000;

export interface PullsState {
  /** Null until they are loaded. */
  data: PullsResponse | null;
  /** The last try did not work, so `data` may be old. */
  failed: boolean;
  refresh: () => void;
}

/** The pull requests Scout follows, read again every minute while `enabled`. */
export function usePulls(enabled: boolean, onUnauthorized: () => void): PullsState {
  const [data, setData] = useState<PullsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const load = () =>
      void fetchPulls({ signal: controller.signal }).then(
        (loaded) => {
          if (controller.signal.aborted) return;
          setData(loaded);
          setFailed(false);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof UnauthorizedError) onUnauthorized();
          else setFailed(true);
        },
      );
    load();
    const stopPoll = startVisibilityInterval(load, POLL_MS);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [enabled, onUnauthorized, attempt]);
  const refresh = useCallback(() => setAttempt((value) => value + 1), []);
  return { data, failed, refresh };
}

/** The open ones as every list has them, what needs the owner first. */
export const TURNS: readonly { turn: PullTurn; label: string }[] = [
  { turn: "you", label: "Your turn" },
  { turn: "unknown", label: "Not known" },
  { turn: "maintainer", label: "Waiting for the maintainer" },
];

export function turnLabel({ state, turn }: Pick<PullDto, "state" | "turn">): string {
  if (state !== "open") return state === "merged" ? "Merged" : "Closed";
  return TURNS.find((known) => known.turn === turn)?.label ?? "Not known";
}

/** How many wait for the owner. None when the list may be old, as it may no longer be true. */
export function pullsForOwner({ data, failed }: PullsState): number {
  if (failed || data === null) return 0;
  return data.pulls.filter(({ state, turn }) => state === "open" && turn === "you").length;
}

export function pullPath(pull: Pick<PullDto, "repo" | "number">): string {
  return `/picks/pull/${pull.repo}/${pull.number}`;
}

/** The pull request a chat was begun for. */
export function pullOfChat(pulls: PullsResponse | null, sessionId: string): PullDto | undefined {
  return pulls?.pulls.find(({ chats }) => chats.includes(sessionId));
}
