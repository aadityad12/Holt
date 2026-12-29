import { createServer, type Server, type Socket } from "node:net";
import { DICTATION_MAX_BYTES, DICTATION_SAMPLE_RATE } from "@holt/shared";
import type { Recognizer } from "./recognizer.js";

/**
 * The speech service's side of its socket. One connection is one recording: 16-bit
 * little-endian mono samples at 16 kHz until the other side ends its half, then one line of
 * JSON back, `{"ok":true,"text":"..."}` or `{"ok":false}`. Recordings are done one after the
 * other; a waiting one is not read, so its sender waits too and nothing piles up in memory.
 */

/** 100 ms. Smaller pieces cost more time in the model than they save. */
const MIN_PIECE_BYTES = (DICTATION_SAMPLE_RATE / 10) * 2;

export interface SpeechServerOptions {
  /** Loads the model. Called for the first recording, and again only if it failed. */
  load: () => Promise<Recognizer>;
  /** Called when there was no connection for this long. */
  idleMs: number;
  onIdle: () => void;
  /** Gets fixed texts only: never sound, text or a library's message. */
  log: (line: string) => void;
}

export function createSpeechServer(options: SpeechServerOptions): Server {
  let model: Promise<Recognizer> | undefined;
  let last: Promise<void> = Promise.resolve();
  let open = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const waitForIdle = (): void => {
    clearTimeout(idle);
    idle = setTimeout(options.onIdle, options.idleMs);
  };
  const loaded = (): Promise<Recognizer> => {
    model ??= options.load().catch((error: unknown) => {
      model = undefined;
      options.log("the speech model could not be loaded");
      throw error;
    });
    return model;
  };

  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
    open += 1;
    clearTimeout(idle);
    socket.on("error", () => {
      socket.destroy();
    });
    socket.once("close", () => {
      open -= 1;
      if (open === 0) waitForIdle();
    });
    const previous = last;
    last = (async () => {
      // The model loads while the recording waits for its turn.
      const ready = loaded().catch(() => undefined);
      await previous;
      const recognizer = await ready;
      if (socket.destroyed) return;
      let answer: { ok: true; text: string } | { ok: false } = { ok: false };
      if (recognizer !== undefined) {
        try {
          answer = { ok: true, text: await recognize(recognizer, socket) };
        } catch {
          if (!socket.destroyed) options.log("a recording could not be turned into text");
        }
      }
      if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`, () => socket.destroy());
    })();
  });
  server.on("listening", waitForIdle);
  server.on("close", () => {
    clearTimeout(idle);
  });
  return server;
}

async function recognize(recognizer: Recognizer, socket: Socket): Promise<string> {
  const recognition = await recognizer.start();
  try {
    let waiting: Buffer[] = [];
    let waitingBytes = 0;
    let total = 0;
    const flush = async (): Promise<void> => {
      const bytes = Buffer.concat(waiting);
      const samples = toSamples(bytes);
      // Half a sample can be left when a piece was cut in the middle of one.
      waiting = bytes.length % 2 === 0 ? [] : [bytes.subarray(bytes.length - 1)];
      waitingBytes = bytes.length % 2;
      if (samples.length > 0) await recognition.feed(samples);
    };
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      const bytes = chunk as Buffer;
      total += bytes.length;
      if (total > DICTATION_MAX_BYTES) throw new Error("too much sound");
      waiting.push(bytes);
      waitingBytes += bytes.length;
      if (waitingBytes >= MIN_PIECE_BYTES) await flush();
    }
    await flush();
    return await recognition.finish();
  } finally {
    recognition.close();
  }
}

function toSamples(bytes: Buffer): Float32Array {
  const samples = new Float32Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = bytes.readInt16LE(i * 2) / 32768;
  }
  return samples;
}
