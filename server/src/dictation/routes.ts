import {
  DICTATION_BYTES_PER_SECOND,
  DICTATION_MAX_BYTES,
  DICTATION_MAX_FRAME_BYTES,
  DICTATION_MAX_SECONDS,
  dictationClientMessageSchema,
  TERMINAL_CLOSE_SIGNED_OUT,
  type DictationError,
  type DictationServerMessage,
  type DictationStatus,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import type { RawData, WebSocket } from "ws";
import { sessionOf } from "../auth/rules.js";
import type { SessionConnections } from "../auth/sessions.js";
import { removeFillers } from "./clean.js";
import type { SpeechClient, SpeechJob } from "./speech-client.js";

/** Sound comes many times a second while somebody records. */
const SILENT_MS = 30_000;
/** For the text after `stop`: the model may have to load, and a retry sends everything at once. */
const ANSWER_MS = 60_000;
/** From `ready` to `stop`, however slowly the sound comes: the model is held all that time. */
const RECORDING_MS = (DICTATION_MAX_SECONDS + 60) * 1000;
const CLOSE_GRACE_MS = 5000;

export interface DictationServices {
  speech: SpeechClient;
  /** From `stop` to the text, in seconds. */
  onText?: (seconds: number) => void;
  /** Tests only: shorter waits than the real ones. */
  waits?: { silentMs?: number; answerMs?: number; recordingMs?: number };
}

/** `GET /api/dictation`: whether to show a microphone at all. */
export function registerDictationApi(api: FastifyInstance, deps: DictationServices): void {
  api.get("/dictation", async (_request, reply): Promise<DictationStatus> => {
    reply.header("cache-control", "no-store");
    return { available: deps.speech.available() };
  });
}

/**
 * `GET /ws/dictation`: one recording (shared/src/dictation.ts has the protocol). Behind the same
 * request rules as every other route, which run before the upgrade. Sound and text pass through
 * and are kept nowhere: not on disk, not in the log and not in the audit.
 */
export function registerDictationRoute(
  scope: FastifyInstance,
  deps: DictationServices & { connections: SessionConnections },
): void {
  /** The connection that is recording or waits for its text. There is one model, so one of them. */
  let current: WebSocket | undefined;
  const silentMs = deps.waits?.silentMs ?? SILENT_MS;
  const answerMs = deps.waits?.answerMs ?? ANSWER_MS;
  const recordingMs = deps.waits?.recordingMs ?? RECORDING_MS;

  scope.get(
    "/dictation",
    { websocket: true, config: { auditRefusals: true } },
    (socket, request) => {
      const session = sessionOf(request);
      if (session === undefined) {
        socket.close(1008, "not signed in");
        return;
      }
      let job: SpeechJob | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let longest: ReturnType<typeof setTimeout> | undefined;
      let bytes = 0;
      let stoppedAt: number | undefined;
      let ended = false;

      const end = (): void => {
        ended = true;
        clearTimeout(timer);
        clearTimeout(longest);
        job?.discard();
        if (current === socket) current = undefined;
      };
      const close = (code: number, reason: string): void => {
        if (ended) return;
        end();
        // A paused socket would never read the answer to its close frame.
        socket.resume();
        socket.close(code, reason);
        const cut = setTimeout(() => {
          socket.terminate();
        }, CLOSE_GRACE_MS);
        cut.unref();
        socket.once("close", () => {
          clearTimeout(cut);
        });
      };
      const fail = (reason: DictationError): void => {
        if (ended) return;
        send(socket, { type: "error", reason });
        close(1000, reason);
      };
      const failAfter = (ms: number, reason: DictationError): void => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          fail(reason);
        }, ms);
      };

      const untrack = deps.connections.track(session.id, {
        close: () => {
          close(TERMINAL_CLOSE_SIGNED_OUT, "signed out");
        },
      });
      socket.on("close", () => {
        untrack();
        end();
      });
      socket.on("error", () => {
        socket.terminate();
      });
      socket.on("message", (data: RawData, isBinary: boolean) => {
        if (ended) return;
        if (job === undefined || stoppedAt !== undefined) {
          fail("bad_message");
          return;
        }
        const frame = toBuffer(data);
        if (!isBinary) {
          if (!isStop(frame)) {
            fail("bad_message");
            return;
          }
          stoppedAt = performance.now();
          clearTimeout(longest);
          failAfter(answerMs + (bytes / DICTATION_BYTES_PER_SECOND) * 1000, "failed");
          job.finish();
          return;
        }
        if (
          frame.length === 0 ||
          frame.length % 2 !== 0 ||
          frame.length > DICTATION_MAX_FRAME_BYTES
        ) {
          fail("bad_message");
          return;
        }
        bytes += frame.length;
        if (bytes > DICTATION_MAX_BYTES) {
          fail("too_long");
          return;
        }
        if (job.write(frame)) {
          failAfter(silentMs, "idle");
        } else {
          // The model is behind. The browser waits, and that is not its silence.
          socket.pause();
          failAfter(answerMs, "failed");
        }
      });

      if (!deps.speech.available()) {
        fail("unavailable");
        return;
      }
      if (current !== undefined) {
        fail("busy");
        return;
      }
      current = socket;
      deps.speech.open().then(
        (opened) => {
          if (ended) {
            opened.discard();
            return;
          }
          job = opened;
          opened.onDrain(() => {
            if (ended || stoppedAt !== undefined) return;
            failAfter(silentMs, "idle");
            socket.resume();
          });
          opened.text.then(
            (text) => {
              if (ended) return;
              if (stoppedAt === undefined) {
                fail("failed");
                return;
              }
              send(socket, { type: "text", text: removeFillers(text) });
              deps.onText?.((performance.now() - stoppedAt) / 1000);
              close(1000, "done");
            },
            () => {
              fail("failed");
            },
          );
          failAfter(silentMs, "idle");
          longest = setTimeout(() => {
            fail("too_long");
          }, recordingMs);
          send(socket, { type: "ready" });
        },
        () => {
          fail("unavailable");
        },
      );
    },
  );
}

function send(socket: WebSocket, message: DictationServerMessage): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return data instanceof ArrayBuffer ? Buffer.from(data) : data;
}

function isStop(frame: Buffer): boolean {
  if (frame.length > 256) return false;
  try {
    return dictationClientMessageSchema.safeParse(JSON.parse(frame.toString("utf8"))).success;
  } catch {
    return false;
  }
}
