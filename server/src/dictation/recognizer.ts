import { DICTATION_SAMPLE_RATE } from "@holt/shared";
import { Splitter } from "./splitter.js";

/** One recording on its way to become text. */
export interface Recognition {
  /** Samples from -1 to 1, at 16 kHz. */
  feed(samples: Float32Array): Promise<void>;
  /** The text of everything that was fed. */
  finish(): Promise<string>;
  /** Frees it. Always called, whether it finished or not. */
  close(): void;
}

export interface Recognizer {
  start(): Promise<Recognition>;
}

/** Without some quiet after it, the model can leave out the last word. */
const CLOSING_SILENCE = DICTATION_SAMPLE_RATE / 2;

/** What the model does with one piece of sound. */
export type Transcribe = (samples: Float32Array) => Promise<string>;

/** Turns pieces into text while the rest is still being spoken, so little is left at the end. */
export function recognizeInPieces(transcribe: Transcribe): Omit<Recognition, "close"> {
  const splitter = new Splitter();
  const texts: string[] = [];
  const add = async (piece: Float32Array): Promise<void> => {
    const padded = new Float32Array(piece.length + CLOSING_SILENCE);
    padded.set(piece);
    const text = (await transcribe(padded)).trim();
    if (text !== "") texts.push(text);
  };
  return {
    async feed(samples) {
      for (const piece of splitter.push(samples)) await add(piece);
    },
    async finish() {
      const rest = splitter.rest();
      if (rest.length > 0) await add(rest);
      return texts.join(" ");
    },
  };
}

/** The real model. */
export async function loadRecognizer(modelPath: string): Promise<Recognizer> {
  // Here, so that only the speech service loads the native library and never Holt itself.
  const { TranscribeModel } = await import("transcribe-cpp");
  const model = await TranscribeModel.load(modelPath, { backend: "cpu" });
  return {
    async start() {
      const session = model.createSession();
      return {
        ...recognizeInPieces(async (samples) => (await session.run(samples)).text),
        close() {
          session.dispose();
        },
      };
    },
  };
}
