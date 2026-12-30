import { describe, expect, it } from "vitest";
import { encodeQr, QR_MAX_BYTES, qrSvgPath, qrTerminal, type QrCode } from "../src/qr.js";

const PAIR_URL = "https://holt.example.ts.net/pair#code=ABCD-EFGH-JKLM";
const LONG_URL = `https://${"a".repeat(120)}.example.com/pair#code=ABCD-EFGH-JKLM`;

/** The 15 format bits of the standard (annex C), by level and mask. */
const FORMAT: Readonly<Record<"L" | "M", readonly string[]>> = {
  L: [
    "111011111000100",
    "111001011110011",
    "111110110101010",
    "111100010011101",
    "110011000101111",
    "110001100011000",
    "110110001000001",
    "110100101110110",
  ],
  M: [
    "101010000010010",
    "101000100100101",
    "101111001111100",
    "101101101001011",
    "100010111111001",
    "100000011001110",
    "100111110010111",
    "100101010100000",
  ],
};
/** The 18 version bits of the standard (annex D). */
const VERSION_BITS: Readonly<Record<number, string>> = {
  7: "000111110010010100",
  8: "001000010110111100",
  9: "001001101010011001",
  10: "001010010011010011",
};
const ALIGNMENT: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};
/** Per version: [blocks, data codewords] of the shorter and the longer blocks, then EC per block. */
const STRUCTURE: Readonly<
  Record<"L" | "M", readonly (readonly [number, number, number, number, number])[]>
> = {
  L: [
    [1, 19, 0, 0, 7],
    [1, 34, 0, 0, 10],
    [1, 55, 0, 0, 15],
    [1, 80, 0, 0, 20],
    [1, 108, 0, 0, 26],
    [2, 68, 0, 0, 18],
    [2, 78, 0, 0, 20],
    [2, 97, 0, 0, 24],
    [2, 116, 0, 0, 30],
    [2, 68, 2, 69, 18],
  ],
  M: [
    [1, 16, 0, 0, 10],
    [1, 28, 0, 0, 16],
    [1, 44, 0, 0, 26],
    [2, 32, 0, 0, 18],
    [2, 43, 0, 0, 24],
    [4, 27, 0, 0, 16],
    [4, 31, 0, 0, 18],
    [2, 38, 2, 39, 22],
    [3, 36, 2, 37, 22],
    [4, 43, 1, 44, 26],
  ],
};
const MASKS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

const dark = (qr: Pick<QrCode, "modules">, row: number, column: number): boolean =>
  qr.modules[row]?.[column] === true;
const bitsAt = (qr: QrCode, cells: readonly (readonly [number, number])[]): string =>
  cells.map(([row, column]) => (dark(qr, row, column) ? "1" : "0")).join("");

/** Both copies of the format information, most significant bit first. */
function formatCopies(qr: QrCode): [string, string] {
  const last = qr.size - 1;
  const first = [0, 1, 2, 3, 4, 5, 7, 8].map((column) => [8, column] as const);
  const up = [7, 5, 4, 3, 2, 1, 0].map((row) => [row, 8] as const);
  const lower = [0, 1, 2, 3, 4, 5, 6].map((step) => [last - step, 8] as const);
  const right = [7, 6, 5, 4, 3, 2, 1, 0].map((step) => [8, last - step] as const);
  return [bitsAt(qr, [...first, ...up]), bitsAt(qr, [...lower, ...right])];
}

function levelAndMask(qr: QrCode): { level: "L" | "M"; mask: number } {
  const [bits] = formatCopies(qr);
  for (const level of ["L", "M"] as const) {
    const mask = FORMAT[level].indexOf(bits);
    if (mask !== -1) return { level, mask };
  }
  throw new Error(`no such format information: ${bits}`);
}

function isFunctionModule(qr: QrCode, row: number, column: number): boolean {
  const { size, version } = qr;
  if (row === 6 || column === 6) return true;
  if (row < 9 && (column < 9 || column >= size - 8)) return true;
  if (row >= size - 8 && column < 9) return true;
  if (version >= 7) {
    if (row < 6 && column >= size - 11) return true;
    if (column < 6 && row >= size - 11) return true;
  }
  const centers = ALIGNMENT[version] ?? [];
  const last = size - 7;
  return centers.some((r) =>
    centers.some((c) => {
      const corner = (r === 6 && (c === 6 || c === last)) || (r === last && c === 6);
      return !corner && Math.abs(row - r) <= 2 && Math.abs(column - c) <= 2;
    }),
  );
}

const EXP: number[] = [];
const LOG: number[] = [];
for (let power = 0, value = 1; power < 255; power += 1) {
  EXP[power] = value;
  LOG[value] = power;
  value = value * 2 > 255 ? (value * 2) ^ 0x11d : value * 2;
}

/** All syndromes of a Reed-Solomon block. Zeros: every codeword is right. */
function syndromes(block: readonly number[], ec: number): number[] {
  return Array.from({ length: ec }, (_, root) =>
    block.reduce((sum, word) => {
      const shifted = sum === 0 ? 0 : (EXP[((LOG[sum] ?? 0) + root) % 255] ?? 0);
      return shifted ^ word;
    }, 0),
  );
}

/** Reads a symbol the way a scanner does, with tables of its own. */
function decode(qr: QrCode): string {
  const { level, mask } = levelAndMask(qr);
  const bits: number[] = [];
  let up = true;
  for (let right = qr.size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < qr.size; step += 1) {
      const row = up ? qr.size - 1 - step : step;
      for (const column of [right, right - 1]) {
        if (!isFunctionModule(qr, row, column)) {
          bits.push(dark(qr, row, column) !== MASKS[mask]?.(row, column) ? 1 : 0);
        }
      }
    }
    up = !up;
  }
  const words: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    words.push(parseInt(bits.slice(index, index + 8).join(""), 2));
  }
  const [shorts, shortData, longs, longData, ec] = STRUCTURE[level][qr.version - 1]!;
  const lengths = [
    ...new Array<number>(shorts).fill(shortData),
    ...new Array<number>(longs).fill(longData),
  ];
  const blocks: number[][] = lengths.map(() => []);
  let next = 0;
  for (let index = 0; index < Math.max(shortData, longData); index += 1) {
    lengths.forEach((length, block) => {
      if (index < length) blocks[block]?.push(words[next++] ?? -1);
    });
  }
  const data = blocks.flat();
  for (let index = 0; index < ec; index += 1) {
    for (const block of blocks) block.push(words[next++] ?? -1);
  }
  expect(next).toBe(words.length);
  for (const block of blocks) {
    expect(syndromes(block, ec)).toEqual(new Array(ec).fill(0));
  }
  const stream = data.map((word) => word.toString(2).padStart(8, "0")).join("");
  expect(stream.slice(0, 4)).toBe("0100");
  const lengthBits = qr.version < 10 ? 8 : 16;
  const length = parseInt(stream.slice(4, 4 + lengthBits), 2);
  const start = 4 + lengthBits;
  const bytes = Uint8Array.from({ length }, (_, index) =>
    parseInt(stream.slice(start + index * 8, start + index * 8 + 8), 2),
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** One hexadecimal number per row, its leftmost module the highest bit. */
function rowsAsHex(qr: QrCode): string {
  return qr.modules
    .map((row) => BigInt(`0b${row.map((cell) => (cell ? "1" : "0")).join("")}`).toString(16))
    .join(" ");
}

describe("encodeQr", () => {
  // Made with two other encoders (the npm packages `qrcode` 1.5 and Nayuki's), which agree.
  it.each([
    [
      "Holt",
      1,
      "1fd07f 105b41 17575d 174d5d 17515d 104741 1fd57f b00 13f197 172d58 740d3 110604 8604a " +
        "1f2b 1fd5f4 105fbd 175b63 175f14 17484f 104cd7 1fd204",
    ],
    [
      PAIR_URL,
      4,
      "1fcb9ba7f 1048e8541 1753afa5d 175b72f5d 175c2485d 105e31c41 1fd55557f 1c65c00 17cbfa57c " +
        "22a12f6d 8f935516 81951c9f 134d04da8 72df1007 ae5cc8ca 1abd18dc dc8e6b1 b238f26d " +
        "fc9a8934 1e8c3d87d c4132398 1489adb29 15d63994a 13b366c0c 1145fa5f2 1657117 1fc374f56 " +
        "105d30f1e 1750a4df9 17533929f 175f08e64 104816d1c 1fd54b7e2",
    ],
    [
      LONG_URL,
      9,
      "1fd4fc7e55647f 1047c928442641 1758aa7defea5d 17491f9aaaad5d 174f41bf545c5d 1056c011454441 " +
        "1fd5555555557f 662b1011000 1467207f455625 39296719aaa33 45037e58bb935 f3f4eaa111018 " +
        "1354235b55565a 7829d410aaa81 126cb5256bb997 14858fea1d1019 b68e25b5d565b 198a0ec1aaaaa1 " +
        "3403325bfb9b5 1739c66a11801a 6eb3d1b55165b 1d9f5b0caaaaa1 b4f5cf8bbd8b1 1db7bdb910139a " +
        "9feaf7f5553fb 1919d571a9a919 35ffcd5babd5d 516c6b1e1111a 19ff9f7f7555f3 1081977aaa8a1 " +
        "265c8e23bbbd5 482ceb6f113ca 18c29853955689 4821a73e2a863 10e548eedbbbf5 d034e0a1d134a " +
        "1cceb9755556ea 6a6ab74a2a8a1 ae102eebfbb45 153fcb8a11437a fd1c9f555d6eb 41672b4aa28a1 " +
        "1bfde9eebb8b51 c2efd8a101a4a 2632b7f555ffb 192771aaa319 1fdf7935b8b95d 104ebe5101131a " +
        "17416b3fc555f3 17497b2a9aa811 175f59fb8bb956 10419a521d12a8 1fde62d35954b9",
    ],
  ])("draws the reference symbol of %s", (text, version, rows) => {
    const qr = encodeQr(text);
    expect(qr.version).toBe(version);
    expect(rowsAsHex(qr)).toBe(rows);
  });

  it("can be read back at every length, in the smallest version that fits", () => {
    // Bytes per version, from the capacity table of the standard.
    const largest = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    const versions = new Set<number>();
    for (let length = 0; length <= QR_MAX_BYTES; length += 1) {
      const text = `${PAIR_URL}/${"kX9-".repeat(60)}`.slice(0, length);
      expect(text).toHaveLength(length);
      const qr = encodeQr(text);
      const fits = largest.findIndex((most) => length <= most);
      // Beyond level M: version 9 holds 230 bytes in level L.
      expect(qr.version).toBe(fits !== -1 ? fits + 1 : length <= 230 ? 9 : 10);
      expect(levelAndMask(qr).level).toBe(fits === -1 ? "L" : "M");
      expect(qr.size).toBe(17 + 4 * qr.version);
      expect(qr.modules).toHaveLength(qr.size);
      expect(qr.modules.every((row) => row.length === qr.size)).toBe(true);
      expect(decode(qr)).toBe(text);
      versions.add(qr.version);
    }
    expect(versions.size).toBe(10);
  });

  it("writes other than ASCII text as UTF-8, and refuses what does not fit", () => {
    expect(decode(encodeQr("Größe → 端末 📱"))).toBe("Größe → 端末 📱");
    expect(() => encodeQr("x".repeat(QR_MAX_BYTES + 1))).toThrow(RangeError);
    expect(() => encodeQr("é".repeat(136))).toThrow(RangeError);
  });

  const everyVersion = [1, 20, 40, 60, 80, 100, 120, 150, 180, 210, 260].map((length) =>
    encodeQr("z".repeat(length)),
  );

  it("has the three finder patterns with separators, and the timing patterns", () => {
    const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
    for (const qr of everyVersion) {
      const far = qr.size - 7;
      for (const [top, left] of [
        [0, 0],
        [0, far],
        [far, 0],
      ] as const) {
        for (let row = -1; row <= 7; row += 1) {
          for (let column = -1; column <= 7; column += 1) {
            const inside = qr.modules[top + row]?.[left + column];
            // Row -1 or 7 and column -1 or 7 are the light separator, or outside the symbol.
            if (inside !== undefined) expect(inside).toBe(finder[row]?.[column] === "1");
          }
        }
      }
      for (let index = 8; index < qr.size - 8; index += 1) {
        expect(dark(qr, 6, index)).toBe(index % 2 === 0);
        expect(dark(qr, index, 6)).toBe(index % 2 === 0);
      }
    }
  });

  it("has the alignment patterns, the dark module, and equal format and version copies", () => {
    for (const qr of everyVersion) {
      const last = qr.size - 7;
      const centers = ALIGNMENT[qr.version] ?? [];
      for (const row of centers) {
        for (const column of centers) {
          if ((row === 6 && (column === 6 || column === last)) || (row === last && column === 6)) {
            continue;
          }
          for (let dr = -2; dr <= 2; dr += 1) {
            for (let dc = -2; dc <= 2; dc += 1) {
              const ring = Math.max(Math.abs(dr), Math.abs(dc));
              expect(dark(qr, row + dr, column + dc)).toBe(ring !== 1);
            }
          }
        }
      }
      expect(dark(qr, qr.size - 8, 8)).toBe(true);
      const [first, second] = formatCopies(qr);
      expect(second).toBe(first);
      expect([...FORMAT.M, ...FORMAT.L]).toContain(first);
      if (qr.version >= 7) {
        const cells = Array.from({ length: 18 }, (_, index) => {
          const bit = 17 - index;
          return [Math.floor(bit / 3), qr.size - 11 + (bit % 3)] as const;
        });
        expect(bitsAt(qr, cells)).toBe(VERSION_BITS[qr.version]);
        expect(
          bitsAt(
            qr,
            cells.map(([row, column]) => [column, row] as const),
          ),
        ).toBe(VERSION_BITS[qr.version]);
      }
    }
  });
});

describe("qrSvgPath", () => {
  /** Paints the rectangles of a path that has only the commands qrSvgPath uses. */
  function paint(path: string, size: number): boolean[][] {
    const grid = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    const rect = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
    expect(path.replace(rect, "")).toBe("");
    for (const [, x, y, width, back] of path.matchAll(rect)) {
      expect(back).toBe(width);
      for (let step = 0; step < Number(width); step += 1) {
        grid[Number(y)]![Number(x) + step] = true;
      }
    }
    return grid;
  }

  it.each([undefined, 0, 2])("draws exactly the dark modules with a quiet zone of %s", (zone) => {
    const qr = encodeQr(PAIR_URL);
    const border = zone ?? 4;
    const { viewBoxSize, path } = qrSvgPath(qr, zone);
    expect(viewBoxSize).toBe(qr.size + 2 * border);
    const grid = paint(path, viewBoxSize);
    for (let row = 0; row < viewBoxSize; row += 1) {
      for (let column = 0; column < viewBoxSize; column += 1) {
        expect(grid[row]?.[column]).toBe(dark(qr, row - border, column - border));
      }
    }
  });

  it("refuses a quiet zone that is not a whole number", () => {
    const qr = encodeQr("x");
    for (const zone of [-1, 1.5, Number.NaN]) {
      expect(() => qrSvgPath(qr, zone)).toThrow(RangeError);
      expect(() => qrTerminal(qr, zone)).toThrow(RangeError);
    }
  });
});

describe("qrTerminal", () => {
  const HALVES: Readonly<Record<string, readonly [boolean, boolean]>> = {
    "█": [true, true],
    "▀": [true, false],
    "▄": [false, true],
    " ": [false, false],
  };

  it.each([undefined, 1])("draws the light modules as blocks with a quiet zone of %s", (zone) => {
    const qr = encodeQr(PAIR_URL);
    const border = zone ?? 4;
    const full = qr.size + 2 * border;
    const text = qrTerminal(qr, zone);
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.slice(0, -1).split("\n");
    expect(lines).toHaveLength(Math.ceil(full / 2));
    lines.forEach((line, index) => {
      expect(line).toHaveLength(full);
      Array.from(line).forEach((char, column) => {
        const [upper, lower] = HALVES[char] ?? [];
        expect(upper).toBe(!dark(qr, index * 2 - border, column - border));
        if (index * 2 + 1 < full) {
          expect(lower).toBe(!dark(qr, index * 2 + 1 - border, column - border));
        } else {
          expect(lower).toBe(false);
        }
      });
    });
  });
});
