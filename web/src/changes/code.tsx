import { startTransition, useEffect, useState, type ReactNode } from "react";
import type { Piece } from "./highlight.js";
import type { ColourJob } from "./highlight.worker.js";
import type { ChangeLine } from "./lines.js";

type Colours = (Piece[] | null)[] | null;

const waiting = new Map<number, (colours: Colours) => void>();
let worker: Worker | undefined;
let lastId = 0;

function startWorker(): Worker {
  const started = new Worker(new URL("./highlight.worker.ts", import.meta.url), {
    type: "module",
  });
  started.onmessage = (event: MessageEvent<{ id: number; colours: Colours }>) => {
    waiting.get(event.data.id)?.(event.data.colours);
    waiting.delete(event.data.id);
  };
  started.onerror = () => {
    started.terminate();
    waiting.clear();
    worker = undefined;
  };
  return started;
}

/** Colours for `rows` once they are ready. Until then, and if they cannot be made, undefined. */
export function useColours(path: string, rows: ChangeLine[], whole: string | null) {
  const [result, setResult] = useState<{ rows: ChangeLine[]; colours: Colours }>();
  useEffect(() => {
    if (typeof Worker === "undefined") return undefined;
    const id = ++lastId;
    waiting.set(id, (colours) => startTransition(() => setResult({ rows, colours })));
    worker ??= startWorker();
    worker.postMessage({ id, path, rows, whole } satisfies ColourJob);
    return () => {
      waiting.delete(id);
    };
  }, [path, rows, whole]);
  return result?.rows === rows ? (result.colours ?? undefined) : undefined;
}

export function renderPiece(piece: Piece, index: number): ReactNode {
  if (typeof piece === "string") return piece;
  return (
    <span key={index} className={piece.name}>
      {piece.pieces.map(renderPiece)}
    </span>
  );
}
