/**
 * A QR code encoder (ISO/IEC 18004) for the pairing address: byte mode, UTF-8,
 * versions 1 to 10. It uses error correction level M (15 %), and level L (7 %)
 * only for a text too long for M in version 10. No dependencies.
 */

/** `modules[row][column]` is true for a dark module. The quiet zone is not part of it. */
export interface QrModules {
  size: number;
  modules: readonly (readonly boolean[])[];
}

export interface QrCode extends QrModules {
  version: number;
}

/** The light border the standard asks for, in modules. */
export const QR_QUIET_ZONE = 4;
/** The longest text encodeQr takes, in UTF-8 bytes. */
export const QR_MAX_BYTES = 271;

type Level = "L" | "M";

const MAX_VERSION = 10;

/** Indexed by version - 1. */
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346] as const;
const EC_PER_BLOCK: Readonly<Record<Level, readonly number[]>> = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
};
const BLOCKS: Readonly<Record<Level, readonly number[]>> = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
};
const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];
/** The two level bits of the format information. */
const LEVEL_BITS: Readonly<Record<Level, number>> = { L: 1, M: 0 };

/** An index that the tables above cover. */
function at<T>(list: ArrayLike<T>, index: number): T {
  const value = list[index];
  if (value === undefined) {
    throw new RangeError("QR index out of range");
  }
  return value;
}

interface Layout {
  version: number;
  level: Level;
  /** Codewords of data over all blocks. */
  data: number;
  ecPerBlock: number;
  blocks: number;
}

function layoutOf(version: number, level: Level): Layout {
  const ecPerBlock = at(EC_PER_BLOCK[level], version - 1);
  const blocks = at(BLOCKS[level], version - 1);
  return {
    version,
    level,
    data: at(TOTAL_CODEWORDS, version - 1) - ecPerBlock * blocks,
    ecPerBlock,
    blocks,
  };
}

/** The bits of the length field in byte mode. */
function lengthBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function chooseLayout(byteLength: number): Layout {
  for (const level of ["M", "L"] as const) {
    for (let version = 1; version <= MAX_VERSION; version += 1) {
      const layout = layoutOf(version, level);
      if (4 + lengthBits(version) + 8 * byteLength <= 8 * layout.data) {
        return layout;
      }
    }
  }
  throw new RangeError(`a QR code can hold at most ${QR_MAX_BYTES} bytes here`);
}

/** The mode, length, text, terminator and padding, as data codewords. */
function dataCodewords(bytes: Uint8Array, layout: Layout): number[] {
  const bits: number[] = [];
  const push = (value: number, count: number): void => {
    for (let bit = count - 1; bit >= 0; bit -= 1) {
      bits.push((value >>> bit) & 1);
    }
  };
  push(0b0100, 4);
  push(bytes.length, lengthBits(layout.version));
  for (const byte of bytes) {
    push(byte, 8);
  }
  const capacity = layout.data * 8;
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const words: number[] = [];
  for (let index = 0; index < bits.length; index += 8) {
    words.push(bits.slice(index, index + 8).reduce((word, bit) => (word << 1) | bit, 0));
  }
  for (let pad = 0xec; words.length < layout.data; pad ^= 0xec ^ 0x11) {
    words.push(pad);
  }
  return words;
}

/** Multiplies in GF(256) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function gfMultiply(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

/** The coefficients of (x - 1)(x - 2)(x - 4)..., without the leading 1. */
function generatorPolynomial(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let step = 0; step < degree; step += 1) {
    for (let index = 0; index < degree; index += 1) {
      result[index] = gfMultiply(at(result, index), root) ^ (result[index + 1] ?? 0);
    }
    root = gfMultiply(root, 2);
  }
  return result;
}

/** The Reed-Solomon error correction codewords of one block. */
function errorCorrection(block: readonly number[], generator: readonly number[]): number[] {
  const remainder = new Array<number>(generator.length).fill(0);
  for (const word of block) {
    const factor = word ^ at(remainder, 0);
    remainder.shift();
    remainder.push(0);
    generator.forEach((coefficient, index) => {
      remainder[index] = at(remainder, index) ^ gfMultiply(coefficient, factor);
    });
  }
  return remainder;
}

/** Splits the data into blocks, adds error correction and interleaves the result. */
function allCodewords(data: readonly number[], layout: Layout): number[] {
  const shortLength = Math.floor(layout.data / layout.blocks);
  const shortBlocks = layout.blocks - (layout.data % layout.blocks);
  const generator = generatorPolynomial(layout.ecPerBlock);
  const dataBlocks: number[][] = [];
  let offset = 0;
  for (let block = 0; block < layout.blocks; block += 1) {
    const length = shortLength + (block < shortBlocks ? 0 : 1);
    dataBlocks.push(data.slice(offset, offset + length));
    offset += length;
  }
  const ecBlocks = dataBlocks.map((block) => errorCorrection(block, generator));
  const interleave = (blocks: readonly number[][], length: number): number[] => {
    const words: number[] = [];
    for (let index = 0; index < length; index += 1) {
      for (const block of blocks) {
        const word = block[index];
        // Only the last word of the longer blocks has no partner.
        if (word !== undefined) {
          words.push(word);
        }
      }
    }
    return words;
  };
  return [...interleave(dataBlocks, shortLength + 1), ...interleave(ecBlocks, layout.ecPerBlock)];
}

/** `value` followed by the remainder of its division by `polynomial` (a BCH code). */
function withBch(value: number, polynomial: number, remainderBits: number): number {
  let remainder = value;
  for (let step = 0; step < remainderBits; step += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> (remainderBits - 1)) * polynomial);
  }
  return (value << remainderBits) | remainder;
}

/** The 15 bits of format information, already masked. */
function formatBits(level: Level, mask: number): number {
  return withBch((LEVEL_BITS[level] << 3) | mask, 0x537, 10) ^ 0x5412;
}

/** Whether a mask inverts the module at (row, column). */
const MASKS: readonly ((row: number, column: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The symbol being drawn. `fixed` marks what is not data and is never masked. */
class Canvas {
  readonly size: number;
  readonly dark: boolean[][];
  readonly fixed: boolean[][];

  constructor(private readonly version: number) {
    this.size = 17 + 4 * version;
    const grid = (): boolean[][] =>
      Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.dark = grid();
    this.fixed = grid();
  }

  private set(row: number, column: number, dark: boolean): void {
    at(this.dark, row)[column] = dark;
    at(this.fixed, row)[column] = true;
  }

  /** Finder patterns with their separators, timing, alignment and version information. */
  drawPatterns(): void {
    const last = this.size - 1;
    for (let index = 0; index < this.size; index += 1) {
      this.set(6, index, index % 2 === 0);
      this.set(index, 6, index % 2 === 0);
    }
    for (const [row, column] of [
      [3, 3],
      [3, last - 3],
      [last - 3, 3],
    ] as const) {
      for (let dr = -4; dr <= 4; dr += 1) {
        for (let dc = -4; dc <= 4; dc += 1) {
          const r = row + dr;
          const c = column + dc;
          if (r >= 0 && r <= last && c >= 0 && c <= last) {
            const ring = Math.max(Math.abs(dr), Math.abs(dc));
            this.set(r, c, ring !== 2 && ring !== 4);
          }
        }
      }
    }
    const centers = at(ALIGNMENT, this.version - 1);
    const end = centers.length - 1;
    centers.forEach((row, i) => {
      centers.forEach((column, j) => {
        // The three corners that hold a finder pattern get none.
        if ((i === 0 && j === 0) || (i === 0 && j === end) || (i === end && j === 0)) {
          return;
        }
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            this.set(row + dr, column + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      });
    });
    if (this.version >= 7) {
      const bits = withBch(this.version, 0x1f25, 12);
      for (let index = 0; index < 18; index += 1) {
        const dark = ((bits >>> index) & 1) === 1;
        const near = Math.floor(index / 3);
        const far = this.size - 11 + (index % 3);
        this.set(near, far, dark);
        this.set(far, near, dark);
      }
    }
  }

  /** Both copies of the format information, and the module that is always dark. */
  drawFormat(level: Level, mask: number): void {
    const bits = formatBits(level, mask);
    const bit = (index: number): boolean => ((bits >>> index) & 1) === 1;
    for (let index = 0; index <= 5; index += 1) {
      this.set(index, 8, bit(index));
    }
    this.set(7, 8, bit(6));
    this.set(8, 8, bit(7));
    this.set(8, 7, bit(8));
    for (let index = 9; index < 15; index += 1) {
      this.set(8, 14 - index, bit(index));
    }
    for (let index = 0; index < 8; index += 1) {
      this.set(8, this.size - 1 - index, bit(index));
    }
    for (let index = 8; index < 15; index += 1) {
      this.set(this.size - 15 + index, 8, bit(index));
    }
    this.set(this.size - 8, 8, true);
  }

  /** Writes the codewords in the zigzag of column pairs, from the lower right corner. */
  drawCodewords(words: readonly number[]): void {
    let index = 0;
    let upward = true;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      // The column of the vertical timing pattern is skipped.
      if (right === 6) {
        right = 5;
      }
      for (let step = 0; step < this.size; step += 1) {
        const row = upward ? this.size - 1 - step : step;
        for (const column of [right, right - 1]) {
          if (!at(at(this.fixed, row), column)) {
            // The few modules left over after the last codeword stay light.
            const word = words[index >>> 3] ?? 0;
            at(this.dark, row)[column] = ((word >>> (7 - (index & 7))) & 1) === 1;
            index += 1;
          }
        }
      }
      upward = !upward;
    }
  }

  /** Inverts the data modules the mask covers. Applying it twice undoes it. */
  applyMask(mask: number): void {
    const inverts = at(MASKS, mask);
    for (let row = 0; row < this.size; row += 1) {
      const line = at(this.dark, row);
      for (let column = 0; column < this.size; column += 1) {
        if (!at(at(this.fixed, row), column) && inverts(row, column)) {
          line[column] = !at(line, column);
        }
      }
    }
  }
}

/** The runs of equal modules along one line: their lengths, starting with a light one (maybe 0). */
function runsOf(line: readonly boolean[]): number[] {
  const runs = [0];
  let dark = false;
  for (const module of line) {
    if (module !== dark) {
      runs.push(0);
      dark = module;
    }
    runs[runs.length - 1] = at(runs, runs.length - 1) + 1;
  }
  return runs;
}

/** The penalty of one row or column: long runs, and shapes that look like a finder pattern. */
function linePenalty(line: readonly boolean[]): number {
  const runs = runsOf(line);
  let penalty = 0;
  for (const run of runs) {
    if (run >= 5) {
      penalty += run - 2;
    }
  }
  // Outside the symbol is light, so a run at the edge counts as long enough.
  const light = (index: number): number =>
    index <= 0 || index >= runs.length - 1 ? Number.POSITIVE_INFINITY : at(runs, index);
  for (let index = 1; index + 4 < runs.length; index += 2) {
    const unit = at(runs, index);
    const finder =
      runs[index + 1] === unit &&
      runs[index + 2] === 3 * unit &&
      runs[index + 3] === unit &&
      runs[index + 4] === unit;
    if (finder) {
      const before = light(index - 1);
      const after = light(index + 5);
      penalty += before >= 4 * unit && after >= unit ? 40 : 0;
      penalty += after >= 4 * unit && before >= unit ? 40 : 0;
    }
  }
  return penalty;
}

/** How hard a symbol is to read, by the four rules of the standard. Lower is better. */
function penaltyOf(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let penalty = 0;
  let darkCount = 0;
  for (let index = 0; index < size; index += 1) {
    penalty += linePenalty(at(modules, index));
    penalty += linePenalty(modules.map((row) => at(row, index)));
    darkCount += at(modules, index).filter(Boolean).length;
  }
  for (let row = 0; row + 1 < size; row += 1) {
    const upper = at(modules, row);
    const lower = at(modules, row + 1);
    for (let column = 0; column + 1 < size; column += 1) {
      const color = upper[column];
      if (color === upper[column + 1] && color === lower[column] && color === lower[column + 1]) {
        penalty += 3;
      }
    }
  }
  const total = size * size;
  // 10 for every whole 5 % the share of dark modules is away from one half.
  penalty += 10 * (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1);
  return penalty;
}

/** Encodes `text` in the smallest version that holds it. Throws a RangeError when none does. */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  const layout = chooseLayout(bytes.length);
  const canvas = new Canvas(layout.version);
  canvas.drawPatterns();
  // Reserves the format modules before the data goes around them.
  canvas.drawFormat(layout.level, 0);
  canvas.drawCodewords(allCodewords(dataCodewords(bytes, layout), layout));
  let best = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < MASKS.length; mask += 1) {
    canvas.applyMask(mask);
    canvas.drawFormat(layout.level, mask);
    const penalty = penaltyOf(canvas.dark);
    if (penalty < bestPenalty) {
      best = mask;
      bestPenalty = penalty;
    }
    canvas.applyMask(mask);
  }
  canvas.applyMask(best);
  canvas.drawFormat(layout.level, best);
  return { version: layout.version, size: canvas.size, modules: canvas.dark };
}

function checkedQuietZone(quietZone: number): number {
  if (!Number.isInteger(quietZone) || quietZone < 0) {
    throw new RangeError("the quiet zone must be a whole number of modules");
  }
  return quietZone;
}

/**
 * The dark modules as the `d` of one SVG path, for a `viewBox` of
 * `0 0 viewBoxSize viewBoxSize`. Draw it dark on a light background, whatever
 * the theme: many scanners do not read a light code on a dark page.
 */
export function qrSvgPath(
  qr: QrModules,
  quietZone: number = QR_QUIET_ZONE,
): { viewBoxSize: number; path: string } {
  const border = checkedQuietZone(quietZone);
  const parts: string[] = [];
  qr.modules.forEach((line, row) => {
    let column = 0;
    for (const [index, run] of runsOf(line).entries()) {
      if (index % 2 === 1) {
        parts.push(`M${column + border} ${row + border}h${run}v1h-${run}z`);
      }
      column += run;
    }
  });
  return { viewBoxSize: qr.size + 2 * border, path: parts.join("") };
}

/**
 * The code as text, two rows of modules to a line. Blocks are the LIGHT
 * modules, so it is right on a terminal with light text on a dark background;
 * set those colors explicitly where the terminal's own are not known. Every
 * line has the same width and ends in a newline.
 */
export function qrTerminal(qr: QrModules, quietZone: number = QR_QUIET_ZONE): string {
  const border = checkedQuietZone(quietZone);
  const full = qr.size + 2 * border;
  const light = (row: number, column: number): boolean =>
    qr.modules[row - border]?.[column - border] !== true;
  let text = "";
  for (let row = 0; row < full; row += 2) {
    for (let column = 0; column < full; column += 1) {
      const upper = light(row, column);
      // An odd height leaves half a line, which is outside the code.
      const lower = row + 1 < full && light(row + 1, column);
      text += upper ? (lower ? "█" : "▀") : lower ? "▄" : " ";
    }
    text += "\n";
  }
  return text;
}
