import { colourRows } from "./highlight.js";
import type { ChangeLine } from "./lines.js";

export interface ColourJob {
  id: number;
  path: string;
  rows: ChangeLine[];
  whole: string | null;
}

// Highlighting a large file takes long enough to stall typing, so it happens off the page's thread.
self.onmessage = (event: MessageEvent<ColourJob>) => {
  const { id, path, rows, whole } = event.data;
  let colours = null;
  try {
    colours = colourRows(path, rows, whole);
  } catch {
    // The text stays plain.
  }
  self.postMessage({ id, colours });
};
