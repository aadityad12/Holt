import type { ApplierLinesRequest } from "@holt/shared";
import { useEffect, useRef, useState } from "react";
import { HighlightBar, useHighlight } from "../highlight.js";
import { passageOf, placeText } from "./passage.js";
import { layText, openPdf, type PDFDocumentProxy } from "./pdf.js";

/** Pages drawn at most. A resume has one; this is for a document that went wrong. */
const MAX_PAGES = 20;
/** The width of a page at 100%, as wide as a letter page on a screen. */
const PAGE_WIDTH = 816;
const ZOOMS = [1, 1.5, 2, 3] as const;
/** Phones refuse a larger canvas. */
const MAX_PIXELS = 12_000_000;

/**
 * Shows a PDF by drawing its pages. The browser's own viewer is not used: a phone browser has
 * none inside a page, and Holt's Content-Security-Policy allows no frame, object or embed.
 */
export function PdfView({
  data,
  label,
  onDiscuss,
}: {
  data: Uint8Array;
  label: string;
  /** Takes a passage the reader highlighted. Without it, highlighting only copies. */
  onDiscuss?: ((passage: ApplierLinesRequest) => void) | undefined;
}) {
  const [opened, setOpened] = useState<PDFDocumentProxy>();
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [width, setWidth] = useState(0);
  const frame = useRef<HTMLDivElement>(null);
  const [passage, letGo] = useHighlight(frame, passageOf);

  /** Frees the PDF that is on screen. */
  const closeShown = useRef<() => void>(undefined);

  // The PDF before stays on screen until the new one is open.
  useEffect(() => {
    let isActive = true;
    let isShown = false;
    const pdf = openPdf(data);
    pdf.document.then(
      (document) => {
        if (!isActive) return;
        isShown = true;
        closeShown.current?.();
        closeShown.current = pdf.close;
        setOpened(document);
        setFailed(false);
      },
      () => {
        if (isActive) setFailed(true);
      },
    );
    return () => {
      isActive = false;
      if (!isShown) pdf.close();
    };
  }, [data]);
  useEffect(
    () => () => {
      closeShown.current?.();
      closeShown.current = undefined;
    },
    [],
  );

  useEffect(() => {
    const element = frame.current;
    if (element === null) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = (): void => {
      // Two pixels are the padding. No width means the view is hidden: its pages stay as they are.
      const room = Math.floor(element.clientWidth) - 2;
      if (room > 0) setWidth(Math.min(PAGE_WIDTH, room));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, 100);
    });
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  const scale = ZOOMS[zoom] ?? 1;
  const pages = Math.min(opened?.numPages ?? 0, MAX_PAGES);
  return (
    <div className="latex-pdf">
      <div className="latex-zoom" role="group" aria-label="Zoom">
        <button
          type="button"
          className="btn-secondary"
          aria-label="Zoom out"
          disabled={zoom === 0}
          onClick={() => setZoom(zoom - 1)}
        >
          −
        </button>
        <output aria-label="Zoom level">{Math.round(scale * 100)}%</output>
        <button
          type="button"
          className="btn-secondary"
          aria-label="Zoom in"
          disabled={zoom === ZOOMS.length - 1}
          onClick={() => setZoom(zoom + 1)}
        >
          +
        </button>
      </div>
      {failed ? (
        <p role="alert" className="latex-note latex-note--error">
          The PDF could not be shown here. You can still download it.
        </p>
      ) : (
        opened === undefined && <p role="status">Opening the PDF…</p>
      )}
      {/* Can be scrolled when zoomed in, so the keyboard has to reach it. */}
      <div
        className="latex-pages"
        ref={frame}
        role="region"
        aria-label={`${label} PDF`}
        tabIndex={0}
      >
        {!failed &&
          opened !== undefined &&
          width > 0 &&
          Array.from({ length: pages }, (_, index) => (
            <Page
              key={index}
              document={opened}
              number={index + 1}
              width={width * scale}
              label={`${label}, page ${String(index + 1)} of ${String(opened.numPages)}`}
            />
          ))}
      </div>
      {onDiscuss !== undefined && passage !== undefined && (
        <HighlightBar
          text={passage.text}
          onDiscuss={() => {
            letGo();
            onDiscuss(passage);
          }}
        />
      )}
      {opened !== undefined && opened.numPages > MAX_PAGES && (
        <p>Only the first {MAX_PAGES} pages are shown. The download has all of them.</p>
      )}
    </div>
  );
}

function Page({
  document,
  number,
  width,
  label,
}: {
  document: PDFDocumentProxy;
  number: number;
  width: number;
  label: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    let cancel = (): void => undefined;
    const draw = async (): Promise<void> => {
      const page = await document.getPage(number);
      const natural = page.getViewport({ scale: 1 });
      const cssScale = width / natural.width;
      const height = natural.height * cssScale;
      const density = Math.min(
        Math.max(window.devicePixelRatio || 1, 1.5),
        Math.sqrt(MAX_PIXELS / (width * height)),
      );
      const viewport = page.getViewport({ scale: cssScale * density });
      // Drawn aside and copied when done, so a page is never blank or half drawn.
      const aside = window.document.createElement("canvas");
      aside.width = Math.floor(viewport.width);
      aside.height = Math.floor(viewport.height);
      if (!active) return;
      const task = page.render({ canvas: aside, viewport });
      cancel = () => task.cancel();
      await task.promise;
      const target = canvas.current;
      if (!active || target === null) return;
      target.width = aside.width;
      target.height = aside.height;
      target.style.aspectRatio = `${String(aside.width)} / ${String(aside.height)}`;
      target.getContext("2d")?.drawImage(aside, 0, 0);
      target.dataset["drawn"] = "true";
      const content = await page.getTextContent();
      const layer = text.current;
      if (!active || layer === null) return;
      layer.replaceChildren();
      const shown = page.getViewport({ scale: cssScale });
      layer.style.setProperty("--total-scale-factor", String(cssScale));
      placeText(await layText(content, layer, shown), content, number, page.view);
    };
    // A page fails when it is replaced or taken away while it is drawn.
    draw().catch(() => undefined);
    return () => {
      active = false;
      cancel();
    };
  }, [document, number, width]);

  return (
    <div className="latex-page" style={{ width }}>
      <canvas ref={canvas} role="img" aria-label={label} />
      {/* The words of the picture, over it: to highlight them, and for a screen reader. */}
      <div className="latex-text-layer" ref={text} />
    </div>
  );
}
