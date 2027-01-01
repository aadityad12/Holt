/**
 * The requests for approval of a terminal session, which has no chat to show them in:
 * its permission hook asks Holt, Holt asks the phone, and the cards are here. It reads
 * the list again every few seconds while the session is alive, and shows a request
 * until the page is closed, so an answer given stays on screen as what it was.
 */
import { type ApprovalDto } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { UnauthorizedError } from "../api.js";
import { fetchApprovals } from "../api/approvals.js";
import { startVisibilityInterval } from "../use-visibility-poll.js";
import { ApprovalCard } from "./ApprovalCard.js";

/** How often a live session's requests are read again. */
export const APPROVALS_POLL_MS = 3000;

export interface SessionApprovalsProps {
  sessionId: string;
  /** The session is alive: its requests can still change. */
  active: boolean;
  onUnauthorized: () => void;
}

export function SessionApprovals({ sessionId, active, onUnauthorized }: SessionApprovalsProps) {
  // Every request seen, by id, in the order first seen.
  const [seen, setSeen] = useState<ApprovalDto[]>([]);

  // Another session: nothing of the last one stays on screen.
  useEffect(() => {
    setSeen([]);
  }, [sessionId]);

  const merge = useCallback((incoming: readonly ApprovalDto[]) => {
    setSeen((current) => {
      const next = [...current];
      let changed = false;
      for (const approval of incoming) {
        const index = next.findIndex((other) => other.id === approval.id);
        if (index === -1) {
          // A request that was answered before this page was opened is history, not a card,
          // unless a tap on a late notification came for this one: it lands on its status.
          if (
            approval.status !== "pending" &&
            window.location.hash !== `#approval-${approval.id}`
          ) {
            continue;
          }
          next.push(approval);
          changed = true;
        } else if (JSON.stringify(next[index]) !== JSON.stringify(approval)) {
          next[index] = approval;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const load = (): void => {
      fetchApprovals(sessionId, { signal: controller.signal }).then(
        (body) => {
          merge(body.approvals);
        },
        (error: unknown) => {
          if (error instanceof UnauthorizedError) onUnauthorized();
          // Any other failure: the next read tries again.
        },
      );
    };
    load();
    if (!active) return () => controller.abort();
    const stopPoll = startVisibilityInterval(load, APPROVALS_POLL_MS);
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [sessionId, active, merge, onUnauthorized]);

  if (seen.length === 0) return null;
  return (
    <div className="approval-list" aria-label="Requests for approval">
      {seen.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          onUpdate={(updated) => {
            merge([updated]);
          }}
          onUnauthorized={onUnauthorized}
        />
      ))}
    </div>
  );
}
