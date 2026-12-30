/** Brings the owner's edits and the agent's together, line by line. */
import { diffArrays } from "diff";

/** Lines `start` to `end` of the old text are replaced by `lines`. */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/** Every line keeps its line break, so that the last one is told apart from an empty one. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function hunksOf(before: readonly string[], after: readonly string[]): Hunk[] {
  const hunks: Hunk[] = [];
  let at = 0;
  let open: Hunk | undefined;
  for (const part of diffArrays([...before], [...after])) {
    if (!part.added && !part.removed) {
      at += part.value.length;
      open = undefined;
      continue;
    }
    if (open === undefined) {
      open = { start: at, end: at, lines: [] };
      hunks.push(open);
    }
    if (part.removed) {
      at += part.value.length;
      open.end = at;
    } else open.lines.push(...part.value);
  }
  return hunks;
}

const same = (a: Hunk, b: Hunk): boolean =>
  a.start === b.start && a.end === b.end && a.lines.join("") === b.lines.join("");
/** Whether both change the same lines, or put something in the same place. */
const collide = (a: Hunk, b: Hunk): boolean =>
  (a.start < b.end && b.start < a.end) ||
  a.start === b.start ||
  a.end === b.start ||
  b.end === a.start;

/** Both sides' changes of `base` in one text, or null when they changed the same lines. */
export function merge(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const lines = linesOf(base);
  const ours = hunksOf(lines, linesOf(mine));
  const others = hunksOf(lines, linesOf(theirs));
  const hunks = [...ours];
  for (const hunk of others) {
    if (ours.some((own) => same(own, hunk))) continue;
    if (ours.some((own) => collide(own, hunk))) return null;
    hunks.push(hunk);
  }
  hunks.sort((a, b) => a.start - b.start);
  let at = 0;
  let merged = "";
  for (const { start, end, lines: added } of hunks) {
    merged += lines.slice(at, start).join("") + added.join("");
    at = end;
  }
  return merged + lines.slice(at).join("");
}

/** What to change in `before` to make it `after`, in characters, with whole lines. */
export function edits(
  before: string,
  after: string,
): { from: number; to: number; insert: string }[] {
  const lines = linesOf(before);
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length);
  return hunksOf(lines, linesOf(after)).map(({ start, end, lines: added }) => ({
    from: offsets[start]!,
    to: offsets[end]!,
    insert: added.join(""),
  }));
}
