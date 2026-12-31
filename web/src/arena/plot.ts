/** Where the points and names of the trade-off chart go. Pixels in, pixels out, nothing drawn. */

export interface PlotPoint {
  key: string;
  name: string;
  /** Usage of a typical run, 0 or more. */
  x: number;
  /** Result, 0 to 1. */
  y: number;
}

export interface Placed extends PlotPoint {
  cx: number;
  cy: number;
  /** Another setup does at least as well for no more, and wins on one of the two. */
  beaten: boolean;
  label: { text: string; x: number; y: number; anchor: "start" | "end"; leader: boolean };
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const RADIUS = 6;
const LINE = 17;
const GAP = 11;
/** Wide enough for the widest letters of the page's font at the chart's text size. */
const LETTER = 7.4;

export const isBeaten = (point: PlotPoint, all: readonly PlotPoint[]): boolean =>
  all.some(
    (other) => other.x <= point.x && other.y >= point.y && (other.x < point.x || other.y > point.y),
  );

/** A round end for an axis from 0, and its steps. */
export function ticksTo(max: number): number[] {
  if (max <= 0) return [0, 1];
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough)!;
  const count = Math.ceil(max / step - 1e-9);
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
}

const overlaps = (a: Box, b: Box): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * Puts every point in `area`, and each name beside its point where it covers no other point or
 * name: next to it if there is room, else further up or down with a line back to the point.
 */
export function placePoints(points: readonly PlotPoint[], maxX: number, area: Box): Placed[] {
  const spots = points.map((point) => ({
    ...point,
    cx: area.left + (point.x / maxX) * (area.right - area.left),
    cy: area.bottom - point.y * (area.bottom - area.top),
  }));
  const taken: Box[] = spots.map(({ cx, cy }) => ({
    left: cx - RADIUS - 2,
    right: cx + RADIUS + 2,
    top: cy - RADIUS - 2,
    bottom: cy + RADIUS + 2,
  }));
  const reach = Math.ceil((area.bottom - area.top) / LINE);
  const longest = Math.floor((area.right - area.left) / 2 / LETTER);
  return spots.map((spot) => {
    const text = spot.name.length > longest ? `${spot.name.slice(0, longest - 1)}…` : spot.name;
    const width = text.length * LETTER;
    let best: Placed["label"] | undefined;
    for (let step = 0; step <= reach * 2 && best === undefined; step += 1) {
      const shift = (step % 2 === 0 ? 1 : -1) * Math.ceil(step / 2) * LINE;
      for (const anchor of ["start", "end"] as const) {
        const x = anchor === "start" ? spot.cx + GAP : spot.cx - GAP;
        const box = {
          left: anchor === "start" ? x : x - width,
          right: anchor === "start" ? x + width : x,
          top: spot.cy + shift - LINE / 2,
          bottom: spot.cy + shift + LINE / 2,
        };
        const isInside =
          box.left >= area.left &&
          box.right <= area.right &&
          box.top >= area.top - LINE / 2 &&
          box.bottom <= area.bottom;
        if (isInside && !taken.some((other) => overlaps(box, other))) {
          taken.push(box);
          best = { text, x, y: spot.cy + shift, anchor, leader: shift !== 0 };
          break;
        }
      }
    }
    // More names than the plot has lines: the table below still has this one.
    best ??= { text: "", x: spot.cx, y: spot.cy, anchor: "start", leader: false };
    return { ...spot, beaten: isBeaten(spot, points), label: best };
  });
}
