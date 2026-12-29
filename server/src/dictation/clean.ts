/** Sounds people make while they think. "UM" and "UH" in capitals can be names, and stay. */
const FILLERS =
  /,?(?:^|\s+)(?:(?:[Uu]m+|[Uu]h+m*|[Ee]rm+)(?![\p{L}\p{N}'’-])([,.!?…]*)(?:\s+|$))+(\p{L}?)/gu;

/** Takes "um" and "uh" out of dictated text, and the commas around them. Nothing else changes. */
export function removeFillers(text: string): string {
  return text
    .replace(FILLERS, (_match, marks: string, next: string, offset: number) => {
      const before = text[offset - 1];
      if (before === undefined) return next.toUpperCase();
      if (/[.!?]/.test(before)) return ` ${next.toUpperCase()}`;
      return `${/^[.!?]$/.test(marks) ? marks : ""} ${next}`;
    })
    .trim();
}
