/** Finds what is left of the made-up text of Holt's built-in templates. */
import { BUILT_IN_TEMPLATES } from "./latex/samples.js";
import { latexText } from "./latex/text.js";
import { plain } from "./quotes.js";

/** What gives a sample away in a few letters. Everything longer is found by its words. */
export const SAMPLE_NAMES = [
  "Juniper Marlowe",
  "junipermarlowe",
  "juniper@example.com",
  "555-0142",
  "Fernhollow",
  "Pellwick",
  "Tidewatch",
  "Mothlight",
  "Saltmarsh Signals",
];
/** This many words in a row are no coincidence. With six, a real letter was once taken for it. */
const RUN_WORDS = 7;

const wordsOf = (text: string): string[] => plain(text).match(/[\p{L}\p{N}]+/gu) ?? [];
const joined = (text: string): string => ` ${wordsOf(text).join(" ")} `;

const SAMPLE_LINES = Object.values(BUILT_IN_TEMPLATES).flatMap((source) =>
  latexText(source).split("\n").map(wordsOf),
);

/**
 * The sample text that is still in `source`. `own` is what is known to be real, the profile and
 * the posting: a name or a sentence that is in there too is not taken for a sample.
 */
export function sampleText(source: string, own: readonly string[]): string[] {
  const real = own.map(joined);
  const isReal = (words: string): boolean => real.some((text) => text.includes(words));
  const raw = plain(source);
  const found = SAMPLE_NAMES.filter((name) => raw.includes(plain(name)) && !isReal(joined(name)));
  const text = joined(latexText(source));
  for (const line of SAMPLE_LINES) {
    for (let at = 0; at + RUN_WORDS <= line.length; at += 1) {
      const run = line.slice(at, at + RUN_WORDS).join(" ");
      if (!text.includes(` ${run} `) || isReal(` ${run} `)) continue;
      found.push(run);
      at += RUN_WORDS - 1;
    }
  }
  return [...new Set(found)];
}
