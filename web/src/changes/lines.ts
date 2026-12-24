export interface ChangeLine {
  kind: "add" | "remove" | "context" | "hunk" | "note";
  old: number | null;
  new: number | null;
  text: string;
  before?: number;
}

export function diffLines(patch: string): ChangeLine[] {
  const rows: ChangeLine[] = [];
  let old = 0;
  let next = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk !== null) {
      old = Number(hunk[1]);
      next = Number(hunk[2]) + (hunk[3] === "0" ? 1 : 0);
      inHunk = true;
      rows.push({ kind: "hunk", old: null, new: null, text: line });
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (inHunk && line.startsWith("+")) {
      rows.push({ kind: "add", old: null, new: next++, text: line.slice(1) });
    } else if (inHunk && line.startsWith("-")) {
      rows.push({ kind: "remove", old: old++, new: null, text: line.slice(1), before: next });
    } else if (inHunk && line.startsWith(" ")) {
      rows.push({ kind: "context", old: old++, new: next++, text: line.slice(1) });
    } else if (inHunk && line.startsWith("\\")) {
      rows.push({ kind: "note", old: null, new: null, text: line.slice(2) });
    }
  }
  return rows;
}

export function wholeLines(text: string, diff: ChangeLine[], deleted: boolean): ChangeLine[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const additions = new Set(diff.filter((line) => line.kind === "add").map((line) => line.new));
  const removed = new Map<number, number>();
  if (!deleted) {
    for (const line of diff) {
      if (line.before !== undefined && !additions.has(line.before)) {
        const anchor = Math.max(1, line.before);
        removed.set(anchor, (removed.get(anchor) ?? 0) + 1);
      }
    }
  }
  const rows: ChangeLine[] = [];
  for (let index = 0; index <= lines.length; index++) {
    const number = index + 1;
    const count = removed.get(number);
    if (count !== undefined) {
      rows.push({
        kind: "note",
        old: null,
        new: null,
        text: count === 1 ? "1 line removed" : `${count} lines removed`,
      });
    }
    const content = lines[index];
    if (content === undefined) continue;
    rows.push({
      kind: deleted ? "remove" : additions.has(number) ? "add" : "context",
      old: deleted ? number : null,
      new: deleted ? null : number,
      text: content,
    });
  }
  return rows;
}
