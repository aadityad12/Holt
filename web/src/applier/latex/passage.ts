import type { ApplierLinesRequest } from "@holt/shared";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";

/** Where a piece of a page's text stands, in points from the page's top left. */
interface Placed {
  page: number;
  x: number;
  /** The line the letters stand on. */
  y: number;
  width: number;
}

const places = new WeakMap<Element, Placed>();

/** Notes where each element of a text layer stands. pdf.js makes one for each piece of text. */
export function placeText(
  elements: readonly Element[],
  { items }: TextContent,
  page: number,
  [left = 0, , , top = 0]: readonly number[],
): void {
  const pieces = items.filter((item) => "str" in item);
  elements.forEach((element, index) => {
    const piece = pieces[index];
    if (piece === undefined) return;
    const [, , , , x, y] = piece.transform as number[];
    places.set(element, {
      page,
      x: (x ?? 0) - left,
      y: top - (y ?? 0),
      width: piece.width,
    });
  });
}

/** The highlighted passage of the PDF pages in `root`, with the places it goes from and to. */
export function passageOf(range: Range, root: HTMLElement): ApplierLinesRequest | undefined {
  let from: ApplierLinesRequest["from"] | undefined;
  let to: ApplierLinesRequest["to"] | undefined;
  let text = "";
  for (const element of root.querySelectorAll(".latex-text-layer span")) {
    const place = places.get(element);
    const node = element.firstChild;
    if (place === undefined || node === null || !range.intersectsNode(node)) continue;
    const all = node.textContent ?? "";
    const start = range.startContainer === node ? range.startOffset : 0;
    const end = range.endContainer === node ? range.endOffset : all.length;
    const part = all.slice(start, end);
    if (part === "") continue;
    // pdf.js puts a <br> where a line of the page ends.
    text += part + (element.nextElementSibling?.tagName === "BR" ? "\n" : "");
    if (part.trim() === "") continue;
    const at = (offset: number) => ({
      page: place.page,
      x: place.x + (place.width * offset) / all.length,
      y: place.y,
    });
    from ??= at(start);
    to = at(end);
  }
  return from === undefined || to === undefined ? undefined : { from, to, text: text.trim() };
}
