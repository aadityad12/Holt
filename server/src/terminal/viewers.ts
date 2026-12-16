import type { SessionDto } from "@holt/shared";
import type { SessionOutcome } from "../sessions/manager.js";

/** What the registry needs from the session manager (#14). */
export interface ViewerHost {
  attachViewer(id: string, viewer: string): Promise<SessionOutcome>;
  detachViewer(id: string, viewer: string): void;
}

export interface ViewerLease {
  /** Names the connection to the session manager. */
  readonly id: string;
  /** Detaches the viewer. The last one to go leaves a `pair` or `own` session unattended. */
  release(): void;
}

export type ViewerAttach =
  | { ok: true; lease: ViewerLease; session: SessionDto }
  | { ok: false; status: number; error: string };

/**
 * The viewers of the sessions, counted and tied to the session manager: the
 * first viewer of a `pair` or `own` session starts its agent (`pending_attach`
 * ends), and when the last one goes the session is marked unattended.
 */
export class ViewerRegistry {
  private readonly leases = new Map<string, Set<string>>();
  private counter = 0;

  constructor(
    private readonly host: ViewerHost,
    private readonly maxViewers: number,
  ) {}

  /** Viewers of a session, including one still being attached. */
  count(sessionId: string): number {
    return this.leases.get(sessionId)?.size ?? 0;
  }

  async attach(sessionId: string): Promise<ViewerAttach> {
    // The place is taken before the first wait, so six at once cannot all pass.
    if (this.count(sessionId) >= this.maxViewers) {
      return { ok: false, status: 429, error: "too many viewers" };
    }
    this.counter += 1;
    const id = `viewer-${this.counter}`;
    let set = this.leases.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.leases.set(sessionId, set);
    }
    set.add(id);
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      const current = this.leases.get(sessionId);
      current?.delete(id);
      if (current?.size === 0) {
        this.leases.delete(sessionId);
      }
      this.host.detachViewer(sessionId, id);
    };
    let outcome: SessionOutcome;
    try {
      outcome = await this.host.attachViewer(sessionId, id);
    } catch (error) {
      release();
      throw error;
    }
    if (!outcome.ok) {
      release();
      return { ok: false, status: outcome.status, error: outcome.error };
    }
    return { ok: true, lease: { id, release }, session: outcome.session };
  }
}
