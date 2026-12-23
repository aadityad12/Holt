/**
 * Text as it is compared: one case, one kind of quote mark and dash, no Markdown marks and
 * single spaces. A model copies a line with small changes of this kind, and no others.
 */
export function plain(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[*_`~\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/^[ \t]*(?:#{1,6}|>|[-+\u2022])[ \t]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

const WORD = /[\p{L}\p{N}]/u;

/** Whether `quote` is in `plainSource` (already `plain`), as whole words. */
export function holdsQuote(plainSource: string, quote: string, minChars: number): boolean {
  const wanted = plain(quote)
    .replace(/^(?:"|'|\.{3}|\s)+/, "")
    .replace(/(?:"|'|\.{3}|\s)+$/, "");
  if (wanted.length < minChars || !WORD.test(wanted)) return false;
  for (let at = plainSource.indexOf(wanted); at >= 0; at = plainSource.indexOf(wanted, at + 1)) {
    const before = plainSource[at - 1] ?? "";
    const after = plainSource[at + wanted.length] ?? "";
    const startsClean = !WORD.test(before) || !WORD.test(wanted[0] ?? "");
    const endsClean = !WORD.test(after) || !WORD.test(wanted.at(-1) ?? "");
    if (startsClean && endsClean) return true;
  }
  return false;
}

/** The shortest line of a posting that can stop a run, such as "PhD required". */
const POSTING_QUOTE_CHARS = 8;
/** The shortest proof from the profile, such as "C++". */
const PROOF_CHARS = 2;

export function inPosting(posting: string, quote: string): boolean {
  return plain(quote).includes(" ") && holdsQuote(plain(posting), quote, POSTING_QUOTE_CHARS);
}

/** Whether one of the owner's own texts holds the proof. A proof may not span two of them. */
export function inProfile(plainTexts: readonly string[], proof: string): boolean {
  return plainTexts.some((text) => holdsQuote(text, proof, PROOF_CHARS));
}
