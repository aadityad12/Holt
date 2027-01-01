/** The files that are open in each chat. They outlive the page, so that no typed text is lost. */
import { ApiResponseError, UnauthorizedError } from "../api.js";
import { fetchFile, putFile } from "../api/files.js";
import type { KeptView } from "./CodeEditor.js";
import { FileBuffer } from "./file-buffer.js";

export interface OpenFiles {
  paths: string[];
  active: string | null;
  /** The owner opened one, and not only Holt the file an agent was at. */
  chosen: boolean;
  buffers: Map<string, FileBuffer>;
  /** Where one was in each, for when the code was hidden and is shown again. */
  views: Map<string, KeptView>;
}

const chats = new Map<string, OpenFiles>();

export function openFilesOf(sessionId: string): OpenFiles {
  let found = chats.get(sessionId);
  if (found === undefined) {
    found = { paths: [], active: null, chosen: false, buffers: new Map(), views: new Map() };
    chats.set(sessionId, found);
  }
  return found;
}

export function bufferOf(sessionId: string, path: string, onUnauthorized: () => void): FileBuffer {
  const { buffers } = openFilesOf(sessionId);
  let buffer = buffers.get(path);
  if (buffer === undefined) {
    buffer = new FileBuffer({
      read: () => fetchFile(sessionId, path, { onUnauthorized }),
      save: (version, text) => putFile(sessionId, { path, version, text }, { onUnauthorized }),
      messageOf: (error) =>
        error instanceof ApiResponseError && error.detail
          ? error.detail
          : error instanceof UnauthorizedError
            ? "You are signed out."
            : "Holt could not be reached.",
    });
    buffers.set(path, buffer);
    void buffer.refresh();
  }
  return buffer;
}

function dirty(): FileBuffer[] {
  return [...chats.values()].flatMap(({ buffers }) =>
    [...buffers.values()].filter((buffer) => buffer.dirty),
  );
}

/** Leaves a chat: what waits is saved, and only text that could not be saved is kept. */
export function leaveFiles(sessionId: string): void {
  const { buffers } = openFilesOf(sessionId);
  for (const [path, buffer] of buffers) {
    if (!buffer.dirty) {
      buffers.delete(path);
      continue;
    }
    void buffer.save().finally(() => {
      if (!buffer.dirty && buffers.get(path) === buffer) buffers.delete(path);
    });
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    const waiting = dirty();
    if (waiting.length === 0) return;
    for (const buffer of waiting) void buffer.save();
    event.preventDefault();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) for (const buffer of dirty()) void buffer.save();
  });
}
