/** Scores what a speech model wrote against what was read aloud. */

/** Lower-case words without punctuation, so only wrong words count and not commas or capitals. */
export function toWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
}

/** The fewest words to change, add or remove to turn `heard` into `said`. */
export function wordErrors(said: readonly string[], heard: readonly string[]): number {
  let previous = Array.from({ length: heard.length + 1 }, (_, index) => index);
  for (const [i, word] of said.entries()) {
    const current = [i + 1];
    for (const [j, other] of heard.entries()) {
      current.push(
        Math.min(
          (previous[j] ?? 0) + (word === other ? 0 : 1),
          (previous[j + 1] ?? 0) + 1,
          (current[j] ?? 0) + 1,
        ),
      );
    }
    previous = current;
  }
  return previous[heard.length] ?? 0;
}

/** Writes a term that was split into words, such as "type script", as the one word it is. */
export function joinTerms(words: readonly string[], terms: readonly string[]): string[] {
  const wanted = new Set(terms.map((term) => toWords(term).join("")));
  const longest = Math.max(0, ...[...wanted].map((term) => term.length));
  const result: string[] = [];
  for (let start = 0; start < words.length;) {
    let joined = "";
    let next = start + 1;
    for (let end = start; end < words.length && joined.length < longest; end += 1) {
      joined += words[end];
      if (wanted.has(joined)) next = end + 1;
    }
    result.push(words.slice(start, next).join(""));
    start = next;
  }
  return result;
}

/**
 * The terms that are not in the text. Spaces do not count, as "Type Script" is
 * easy to read and to fix, but a term must start and end where words do.
 */
export function missedTerms(terms: readonly string[], text: string): string[] {
  const words = new Set(joinTerms(toWords(text), terms));
  return terms.filter((term) => !words.has(toWords(term).join("")));
}

/** The samples of a 16 kHz mono 16-bit WAV file, as the model wants them. */
export function readWav(file: Buffer): Float32Array {
  if (file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let format = "";
  for (let at = 12; at + 8 <= file.length;) {
    const id = file.toString("latin1", at, at + 4);
    const start = at + 8;
    const size = file.readUInt32LE(at + 4);
    const end = Math.min(start + size, file.length);
    if (id === "fmt " && end - start >= 16) {
      format = [0, 2, 4, 14]
        .map((offset) =>
          offset === 4 ? file.readUInt32LE(start + offset) : file.readUInt16LE(start + offset),
        )
        .join("/");
    } else if (id === "data") {
      if (format !== "1/1/16000/16") {
        throw new Error("the WAV file must be 16 kHz, mono and 16-bit");
      }
      const samples = new Float32Array(Math.floor((end - start) / 2));
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = file.readInt16LE(start + i * 2) / 32768;
      }
      return samples;
    }
    at = start + size + (size % 2);
  }
  throw new Error("the WAV file has no sound in it");
}
