import { statSync } from "node:fs";
import { connect } from "node:net";
import { z } from "zod";

/** The socket of holt-dictation.socket (deploy/systemd), which only the holt user can open. */
export const DICTATION_SOCKET = "/run/holt-dictation/sock";

const CONNECT_TIMEOUT_MS = 5000;
/** JSON of the most words anybody says in ten minutes, many times over. */
const MAX_ANSWER_BYTES = 1024 * 1024;

const answerSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), text: z.string() }),
  z.strictObject({ ok: z.literal(false) }),
]);

/** One recording at the speech service. */
export interface SpeechJob {
  /** False when the service has enough for now: wait for `onDrain`. */
  write(sound: Buffer): boolean;
  onDrain(listener: () => void): void;
  /** There is no more sound. */
  finish(): void;
  /** The text. Rejects when the service stopped or could not do it, also before `finish`. */
  readonly text: Promise<string>;
  /** Drops the recording. */
  discard(): void;
}

export interface SpeechClient {
  available(): boolean;
  /** Rejects when the service cannot be reached. */
  open(): Promise<SpeechJob>;
}

export function createSpeechClient(options: { socketPath?: string } = {}): SpeechClient {
  const socketPath = options.socketPath ?? DICTATION_SOCKET;
  return {
    available() {
      try {
        return statSync(socketPath).isSocket();
      } catch {
        return false;
      }
    },
    open() {
      return new Promise((resolve, reject) => {
        const socket = connect({ path: socketPath, allowHalfOpen: true });
        const timer = setTimeout(() => {
          socket.destroy(new Error("the speech service did not answer"));
        }, CONNECT_TIMEOUT_MS);
        const text = new Promise<string>((done, failed) => {
          const parts: Buffer[] = [];
          let size = 0;
          socket.on("data", (part: Buffer) => {
            size += part.length;
            if (size > MAX_ANSWER_BYTES) socket.destroy(new Error("the answer is too long"));
            else parts.push(part);
          });
          socket.once("end", () => {
            try {
              const answer = answerSchema.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
              if (answer.ok) done(answer.text);
              else failed(new Error("the speech service could not do it"));
            } catch {
              // Not the parser's error: it can quote the answer, which is what the owner said.
              failed(new Error("the speech service gave no answer"));
            }
            socket.destroy();
          });
          socket.once("error", failed);
          socket.once("close", () => {
            failed(new Error("the speech service closed the connection"));
          });
        });
        // Whoever opened it may be gone before there is an answer.
        text.catch(() => undefined);
        socket.once("error", reject);
        socket.once("close", () => {
          clearTimeout(timer);
        });
        socket.once("connect", () => {
          clearTimeout(timer);
          resolve({
            write: (sound) => socket.write(sound),
            onDrain: (listener) => {
              socket.on("drain", listener);
            },
            finish: () => {
              socket.end();
            },
            text,
            discard: () => {
              socket.destroy();
            },
          });
        });
      });
    },
  };
}
