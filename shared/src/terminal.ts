import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/**
 * The terminal's WebSocket protocol (`GET /ws/terminal/:sessionId` and
 * `GET /ws/owner-shell`).
 *
 * Binary frames carry raw terminal bytes: server to client, the output of the
 * session's one shared PTY; client to server, keyboard input. Text frames
 * carry the JSON control messages below.
 */

/** The largest frame the server accepts from a viewer, in bytes. */
export const TERMINAL_MAX_INPUT_BYTES = 16 * 1024;
export const TERMINAL_MIN_COLS = 20;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 5;
export const TERMINAL_MAX_ROWS = 200;
export const TERMINAL_MAX_VIEWERS = 5;

/** Close codes the server uses, besides the standard ones (1009 too big, 1013 too slow). */
export const TERMINAL_CLOSE_TOO_BIG = 1009;
export const TERMINAL_CLOSE_TOO_SLOW = 1013;
/** No frame from the viewer for 60 seconds. */
export const TERMINAL_CLOSE_IDLE = 4408;
/** The session ended: do not reconnect. */
export const TERMINAL_CLOSE_SESSION_ENDED = 4410;
/** The viewer's sign-in ended: do not reconnect. */
export const TERMINAL_CLOSE_SIGNED_OUT = 4401;
/** A check refused the terminal after the upgrade: do not reconnect. */
export const TERMINAL_CLOSE_REFUSED = 4403;
/** The server is shutting down: reconnect. */
export const TERMINAL_CLOSE_SHUTDOWN = 1001;

/** Messages a viewer sends as text frames. */
export const terminalClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("input"), data: z.string() }),
  z.strictObject({
    type: z.literal("resize"),
    cols: z.number().int(),
    rows: z.number().int(),
  }),
  z.strictObject({ type: z.literal("claim_control") }),
  z.strictObject({ type: z.literal("redraw") }),
  z.strictObject({ type: z.literal("ping") }),
  z.strictObject({ type: z.literal("pong") }),
]);
export type TerminalClientMessage = z.infer<typeof terminalClientMessageSchema>;

/** Messages the server sends as text frames. */
export const terminalServerMessageSchema = z.discriminatedUnion("type", [
  /**
   * The first frame. `controller` says whether this viewer controls the size;
   * `seq` counts every byte the PTY ever printed, up to the replay that
   * follows; `wrapped` says the replay is shorter than the whole history.
   */
  z.strictObject({
    type: z.literal("hello"),
    cols: z.number().int(),
    rows: z.number().int(),
    controller: z.boolean(),
    seq: z.number().int().nonnegative(),
    wrapped: z.boolean(),
  }),
  /** This viewer gained or lost control of the size. */
  z.strictObject({ type: z.literal("controller"), controller: z.boolean() }),
  /** The terminal's size, when the controller changed it. */
  z.strictObject({
    type: z.literal("size"),
    cols: z.number().int(),
    rows: z.number().int(),
  }),
  z.strictObject({ type: z.literal("pong") }),
  z.strictObject({
    type: z.literal("status"),
    state: z.enum(["closed"]),
    reason: z.string().max(100).optional(),
  }),
  z.strictObject({
    type: z.literal("error"),
    reason: z.string().max(100),
  }),
]);
export type TerminalServerMessage = z.infer<typeof terminalServerMessageSchema>;

export function clampTerminalSize(cols: number, rows: number): { cols: number; rows: number } {
  return {
    cols: Math.min(TERMINAL_MAX_COLS, Math.max(TERMINAL_MIN_COLS, cols)),
    rows: Math.min(TERMINAL_MAX_ROWS, Math.max(TERMINAL_MIN_ROWS, rows)),
  };
}
