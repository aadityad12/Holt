import {
  CHAT_MAX_STORED_EVENTS,
  chatEventSchema,
  type ChatEvent,
  type StoredChatEvent,
} from "@holt/shared";
import type { Db } from "../db.js";

interface Row {
  session_id: string;
  seq: number;
  ts: string;
  type: StoredChatEvent["type"];
  payload: string;
}

/** What the frame of a stored event adds to its payload: the session, seq, ts and type. */
const FRAME_OVERHEAD_BYTES = 160;

/**
 * The events of the chat sessions (table `chat_events`), at most
 * `CHAT_MAX_STORED_EVENTS` per session: the oldest go as new ones arrive. What
 * is given to `append` must have been through `sanitizeEvent` already.
 */
export class ChatStore {
  private insertEvent: ((sessionId: string, event: ChatEvent, ts: string) => number) | undefined;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
    private readonly maxEvents: number = CHAT_MAX_STORED_EVENTS,
  ) {}

  /** The statements are made on first use, so a database without the table fails only then. */
  private get insert(): (sessionId: string, event: ChatEvent, ts: string) => number {
    if (this.insertEvent === undefined) {
      const { db, maxEvents } = this;
      const last = db.prepare(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_events WHERE session_id = ?",
      );
      const add = db.prepare(
        "INSERT INTO chat_events (session_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, ?)",
      );
      const trim = db.prepare("DELETE FROM chat_events WHERE session_id = ? AND seq <= ?");
      this.insertEvent = db.transaction(
        (sessionId: string, event: ChatEvent, ts: string): number => {
          const seq = (last.get(sessionId) as { seq: number }).seq + 1;
          add.run(sessionId, seq, ts, event.type, JSON.stringify(event));
          trim.run(sessionId, seq - maxEvents);
          return seq;
        },
      );
    }
    return this.insertEvent;
  }

  append(sessionId: string, event: ChatEvent): StoredChatEvent {
    const ts = new Date(this.now()).toISOString();
    const seq = this.insert(sessionId, event, ts);
    return { session_id: sessionId, seq, ts, type: event.type, event };
  }

  /** The number of the newest stored event of a session, 0 when it has none. */
  lastSeq(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_events WHERE session_id = ?")
      .get(sessionId) as { seq: number };
    return row.seq;
  }

  /** The state of the owner's notes a provider was last told of in a session; "" for none. */
  notesGiven(sessionId: string, provider: string): string {
    const row = this.db
      .prepare(
        "SELECT json_extract(payload, '$.given.notes') AS notes FROM chat_events " +
          "WHERE session_id = ? AND type = 'note' " +
          "AND json_extract(payload, '$.given.provider') = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId, provider) as { notes: string } | undefined;
    return row?.notes ?? "";
  }

  /** Every stored event of a session, oldest first. */
  list(sessionId: string): StoredChatEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM chat_events WHERE session_id = ? ORDER BY seq")
      .all(sessionId) as Row[];
    const events: StoredChatEvent[] = [];
    for (const row of rows) {
      try {
        const parsed = chatEventSchema.safeParse(JSON.parse(row.payload));
        if (parsed.success) {
          events.push({
            session_id: row.session_id,
            seq: row.seq,
            ts: row.ts,
            type: row.type,
            event: parsed.data,
          });
        }
      } catch {
        // A row that cannot be read is left out; the numbers of the others stay.
      }
    }
    return events;
  }

  /**
   * The newest events whose frames fit in `maxBytes`, oldest first, and whether
   * older ones were left out. The newest event is always in, however big it is.
   */
  listTail(sessionId: string, maxBytes: number): { events: StoredChatEvent[]; truncated: boolean } {
    const rows = this.db
      .prepare("SELECT * FROM chat_events WHERE session_id = ? ORDER BY seq DESC")
      .iterate(sessionId) as IterableIterator<Row>;
    const events: StoredChatEvent[] = [];
    let used = 0;
    let truncated = false;
    for (const row of rows) {
      const size = Buffer.byteLength(row.payload) + FRAME_OVERHEAD_BYTES;
      if (events.length > 0 && used + size > maxBytes) {
        truncated = true;
        break;
      }
      try {
        const parsed = chatEventSchema.safeParse(JSON.parse(row.payload));
        if (parsed.success) {
          used += size;
          events.push({
            session_id: row.session_id,
            seq: row.seq,
            ts: row.ts,
            type: row.type,
            event: parsed.data,
          });
        }
      } catch {
        // A row that cannot be read is left out; the numbers of the others stay.
      }
    }
    return { events: events.reverse(), truncated };
  }

  count(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM chat_events WHERE session_id = ?")
      .get(sessionId) as { n: number };
    return row.n;
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM chat_events WHERE session_id = ?").run(sessionId);
  }
}
