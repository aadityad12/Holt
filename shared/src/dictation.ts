import { z } from "zod";

/**
 * Dictation: the owner's speech becomes text in a text box (`GLOSSARY.md`).
 *
 * `GET /api/dictation` says if this Holt can do it. `GET /ws/dictation` is one recording:
 *
 * 1. The server sends `ready`. The browser may then send sound, in binary frames of 16-bit
 *    little-endian mono samples at 16 kHz, while the owner is still speaking.
 * 2. The browser sends `stop` when the recording is complete.
 * 3. The server answers with `text`, or at any time with `error`, and closes.
 *
 * Closing without `stop` discards the recording. The server keeps nothing: the browser holds
 * the recording until it has the text, and to try again it sends all of it on a new connection,
 * as fast as the connection takes it.
 */
export const DICTATION_PATH = "/ws/dictation";
export const DICTATION_SAMPLE_RATE = 16_000;
export const DICTATION_BYTES_PER_SECOND = DICTATION_SAMPLE_RATE * 2;
export const DICTATION_MAX_SECONDS = 600;
/** The server allows a little more than the limit, as the browser stops on a timer. */
export const DICTATION_MAX_BYTES = (DICTATION_MAX_SECONDS + 5) * DICTATION_BYTES_PER_SECOND;
/** One frame of sound, at most. An odd number of bytes is refused. */
export const DICTATION_MAX_FRAME_BYTES = 32 * 1024;

export const dictationStatusSchema = z.strictObject({ available: z.boolean() });
export type DictationStatus = z.infer<typeof dictationStatusSchema>;

export const dictationClientMessageSchema = z.strictObject({ type: z.literal("stop") });
export type DictationClientMessage = z.infer<typeof dictationClientMessageSchema>;

export const DICTATION_ERRORS = [
  /** The speech service is not installed or does not answer. */
  "unavailable",
  /** Other recordings are being turned into text. */
  "busy",
  /** More sound than `DICTATION_MAX_BYTES`. */
  "too_long",
  /** Something that is not part of this protocol. */
  "bad_message",
  /** No sound arrived for a while and there was no `stop`. */
  "idle",
  /** The speech service stopped while it worked. */
  "failed",
] as const;
export type DictationError = (typeof DICTATION_ERRORS)[number];

export const dictationServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready") }),
  /** Empty when no words were heard. */
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("error"), reason: z.enum(DICTATION_ERRORS) }),
]);
export type DictationServerMessage = z.infer<typeof dictationServerMessageSchema>;
