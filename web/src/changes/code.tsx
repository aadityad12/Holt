import { startTransition, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Piece } from "./highlight.js";
import type { ColourJob } from "./highlight.worker.js";
import type { ChangeLine } from "./lines.js";

type Colours = (Piece[] | null)[] | null;

const CACHE_MAX = 64;
const MAX_IN_FLIGHT = 2;

const colourCache = new Map<string, Colours>();
const waiting = new Map<number, { cacheKey: string; resolve: (colours: Colours) => void }>();
const pending: { job: ColourJob; cacheKey: string; resolve: (colours: Colours) => void }[] = [];
let worker: Worker | undefined;
let lastId = 0;

function hashStrings(parts: readonly string[]): string {
  let h = 2166136261;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      h ^= part.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 10;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function cacheKeyOf(path: string, rows: ChangeLine[], whole: string | null): string {
  if (whole !== null) {
    return `${path}\0w\0${whole.length}\0${rows.length}\0${hashStrings([whole])}`;
  }
  return `${path}\0d\0${rows.length}\0${hashStrings(rows.map((row) => `${row.kind}:${row.old ?? ""}:${row.new ?? ""}:${row.text}`))}`;
}

function storeCache(key: string, colours: Colours): void {
  if (colourCache.has(key)) colourCache.delete(key);
  else if (colourCache.size >= CACHE_MAX) {
    const oldest = colourCache.keys().next();
    if (!oldest.done) colourCache.delete(oldest.value);
  }
  colourCache.set(key, colours);
}

function pumpWorker(): void {
  while (waiting.size < MAX_IN_FLIGHT && pending.length > 0) {
    const next = pending.shift()!;
    waiting.set(next.job.id, { cacheKey: next.cacheKey, resolve: next.resolve });
    worker ??= startWorker();
    worker.postMessage(next.job);
  }
}

function startWorker(): Worker {
  const started = new Worker(new URL("./highlight.worker.ts", import.meta.url), {
    type: "module",
  });
  started.onmessage = (event: MessageEvent<{ id: number; colours: Colours }>) => {
    const entry = waiting.get(event.data.id);
    waiting.delete(event.data.id);
    if (entry !== undefined) {
      storeCache(entry.cacheKey, event.data.colours);
      entry.resolve(event.data.colours);
    }
    pumpWorker();
  };
  started.onerror = () => {
    started.terminate();
    waiting.clear();
    pending.length = 0;
    worker = undefined;
  };
  return started;
}

/** Colours for `rows` once they are ready. Cached by content; queued requests cancel on unmount. */
export function useColours(path: string, rows: ChangeLine[], whole: string | null) {
  const key = useMemo(() => cacheKeyOf(path, rows, whole), [path, rows, whole]);
  const cached = colourCache.get(key);
  const [result, setResult] = useState<{ key: string; colours: Colours }>();

  useEffect(() => {
    if (cached !== undefined || typeof Worker === "undefined") return undefined;
    const id = ++lastId;
    const resolve = (colours: Colours) => startTransition(() => setResult({ key, colours }));
    pending.push({ job: { id, path, rows, whole }, cacheKey: key, resolve });
    pumpWorker();
    return () => {
      const idx = pending.findIndex((item) => item.job.id === id);
      if (idx !== -1) pending.splice(idx, 1);
      waiting.delete(id);
    };
  }, [cached, key, path, rows, whole]);

  if (cached !== undefined) return cached ?? undefined;
  return result?.key === key ? (result.colours ?? undefined) : undefined;
}

export function renderPiece(piece: Piece, index: number): ReactNode {
  if (typeof piece === "string") return piece;
  return (
    <span key={index} className={piece.name}>
      {piece.pieces.map(renderPiece)}
    </span>
  );
}
