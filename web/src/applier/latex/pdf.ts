import type { PageViewport, PDFDocumentProxy } from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";

/**
 * pdf.js, from Holt's own origin and only when a PDF is first shown: it is about 1.8 MB, and
 * the service worker does not fetch it ahead of time either (vite.config.ts). The older-browser
 * build is used so that a phone a few versions behind still shows the document.
 *
 * It needs nothing more than Holt's Content-Security-Policy gives: scripts and the worker come
 * from 'self', and the fonts in a PDF are handed to the browser as data, not as an address.
 */
async function loadPdfJs() {
  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

let library: ReturnType<typeof loadPdfJs> | undefined;

/** Opens a PDF. `close` frees it, also while it is still opening. */
export function openPdf(data: Uint8Array): {
  document: Promise<PDFDocumentProxy>;
  close: () => void;
} {
  let closed = false;
  let close = (): void => undefined;
  const document = (async () => {
    library ??= loadPdfJs();
    let pdfjs: Awaited<typeof library>;
    try {
      pdfjs = await library;
    } catch (error) {
      // Offline, for example: the next PDF tries again.
      library = undefined;
      throw error;
    }
    if (closed) throw new Error("closed");
    // pdf.js takes the bytes away from the array it is given.
    const task = pdfjs.getDocument({
      data: data.slice(),
      // WebAssembly would need a looser policy. It is for image formats LaTeX does not use.
      useWasm: false,
      stopAtErrors: false,
    });
    close = () => void task.destroy();
    return task.promise;
  })();
  return {
    document,
    close: () => {
      closed = true;
      close();
    },
  };
}

/** Lays the text of a page, unseen, over its picture. Answers an element for each piece. */
export async function layText(
  content: TextContent,
  container: HTMLElement,
  viewport: PageViewport,
): Promise<readonly Element[]> {
  if (library === undefined) return [];
  const { TextLayer } = await library;
  const layer = new TextLayer({ textContentSource: content, container, viewport });
  await layer.render();
  return layer.textDivs;
}

export type { PDFDocumentProxy };
