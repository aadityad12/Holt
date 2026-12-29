import { DICTATION_SAMPLE_RATE } from "@holt/shared";

/**
 * Cuts a recording into pieces at the speaker's pauses, so that the model can work on what was
 * said while more is still being said. The model hears each piece whole: its own way of listening
 * along costs about seven times the work (docs/measurements.md).
 *
 * A pause is quiet compared with the rest of the piece, not with a fixed level, as microphones and
 * rooms differ. The longer a piece gets, the shorter the pause it takes, and at `LONGEST` it is
 * cut at its quietest place whatever that is. No sample is lost or used twice.
 */
const FRAME = DICTATION_SAMPLE_RATE / 50; // 20 ms
/** From this many seconds, a pause of this many seconds is enough. */
const PAUSES = [
  { from: 6, pause: 0.5 },
  { from: 12, pause: 0.2 },
] as const;
const LONGEST = 24;
/** Where to look for the quietest place then: not close to the end, where a word may have begun. */
const LAST_RESORT = { from: 14, to: 23.5 } as const;

const frames = (seconds: number): number => Math.round(seconds * 50);

export class Splitter {
  private parts: Float32Array[] = [];
  private length = 0;
  /** The loudness of each whole frame so far. */
  private levels: number[] = [];
  /** The sum of squares of the frame that is not whole yet. */
  private energy = 0;
  private counted = 0;

  /** Adds samples, and returns the pieces that are ready. */
  push(samples: Float32Array): Float32Array[] {
    this.add(samples);
    const ready: Float32Array[] = [];
    for (let cut = this.findCut(); cut !== undefined; cut = this.findCut()) {
      const all = this.take();
      ready.push(all.slice(0, cut * FRAME));
      this.add(all.slice(cut * FRAME));
    }
    return ready;
  }

  /** What is left when the recording ends. */
  rest(): Float32Array {
    return this.take();
  }

  private add(samples: Float32Array): void {
    this.parts.push(samples);
    this.length += samples.length;
    for (const sample of samples) {
      this.energy += sample * sample;
      this.counted += 1;
      if (this.counted === FRAME) {
        this.levels.push(Math.sqrt(this.energy / FRAME));
        this.energy = 0;
        this.counted = 0;
      }
    }
  }

  private take(): Float32Array {
    const all = new Float32Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      all.set(part, at);
      at += part.length;
    }
    this.parts = [];
    this.length = 0;
    this.levels = [];
    this.energy = 0;
    this.counted = 0;
    return all;
  }

  /** The frame to cut before, in the middle of a pause, or undefined for not yet. */
  private findCut(): number | undefined {
    const { levels } = this;
    if (levels.length < frames(PAUSES[0].from)) return undefined;
    const sorted = [...levels].sort((a, b) => a - b);
    const quiet = sorted[Math.floor(sorted.length * 0.01)] ?? 0;
    const loud = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
    // Nearer to the room than to the voice. With little between them there is no telling.
    const limit = quiet + (loud - quiet) * 0.12;
    if (loud > quiet * 2) {
      let start: number | undefined;
      for (let i = 0; i <= levels.length; i += 1) {
        if (i < levels.length && (levels[i] ?? 0) <= limit) {
          start ??= i;
          const long = PAUSES.findLast(({ from }) => i >= frames(from));
          // Cut as soon as the pause is long enough: the speaker may be done.
          if (long !== undefined && i + 1 - start >= frames(long.pause)) {
            return Math.floor((start + i + 1) / 2);
          }
        } else {
          start = undefined;
        }
      }
    }
    if (levels.length < frames(LONGEST)) return undefined;
    let best = frames(LAST_RESORT.from);
    let least = Infinity;
    // 100 ms around each place, as a single quiet frame can be inside a word.
    for (let i = best; i < frames(LAST_RESORT.to); i += 1) {
      let level = 0;
      for (let j = i - 2; j <= i + 2; j += 1) level += levels[j] ?? 0;
      if (level < least) {
        least = level;
        best = i;
      }
    }
    return best;
  }
}
