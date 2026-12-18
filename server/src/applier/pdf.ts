import { fileURLToPath } from "node:url";
import { Marked, type Token, type Tokens } from "marked";
import PDFDocument from "pdfkit";

const fontFile = (subset: "latin" | "latin-ext", weight: 400 | 700) =>
  fileURLToPath(
    import.meta.resolve(`@fontsource/noto-sans/files/noto-sans-${subset}-${weight}-normal.woff`),
  );
/** Noto Sans ships as subsets; each text run is set in the subset that has its glyphs. */
const FONTS = {
  body: fontFile("latin", 400),
  "body-ext": fontFile("latin-ext", 400),
  heading: fontFile("latin", 700),
  "heading-ext": fontFile("latin-ext", 700),
};
// The unicode-range of each subset, from @fontsource/noto-sans's CSS.
type Range = readonly [number, number];
const LATIN: readonly Range[] = [
  [0x0000, 0x00ff],
  [0x0131, 0x0131],
  [0x0152, 0x0153],
  [0x02bb, 0x02bc],
  [0x02c6, 0x02c6],
  [0x02da, 0x02da],
  [0x02dc, 0x02dc],
  [0x0304, 0x0304],
  [0x0308, 0x0308],
  [0x0329, 0x0329],
  [0x2000, 0x206f],
  [0x20ac, 0x20ac],
  [0x2122, 0x2122],
  [0x2191, 0x2191],
  [0x2193, 0x2193],
  [0x2212, 0x2212],
  [0x2215, 0x2215],
  [0xfeff, 0xfeff],
  [0xfffd, 0xfffd],
];
const LATIN_EXT: readonly Range[] = [
  [0x0100, 0x02ba],
  [0x02bd, 0x02c5],
  [0x02c7, 0x02cc],
  [0x02ce, 0x02d7],
  [0x02dd, 0x02ff],
  [0x1d00, 0x1dbf],
  [0x1e00, 0x1e9f],
  [0x1ef2, 0x1eff],
  [0x2020, 0x2020],
  [0x20a0, 0x20ab],
  [0x20ad, 0x20c0],
  [0x2113, 0x2113],
  [0x2c60, 0x2c7f],
  [0xa720, 0xa7ff],
];
const covers = (ranges: readonly Range[], point: number) =>
  ranges.some(([first, last]) => point >= first && point <= last);
const markdown = new Marked({ gfm: false });

type Family = "body" | "heading";

/** Splits text into runs, each set in the subset font that covers it. */
export function fontRuns(
  text: string,
  family: Family,
): { font: keyof typeof FONTS; text: string }[] {
  const runs: { font: keyof typeof FONTS; text: string }[] = [];
  for (const char of text) {
    const point = char.codePointAt(0) ?? 0;
    const font =
      !covers(LATIN, point) && covers(LATIN_EXT, point) ? (`${family}-ext` as const) : family;
    const last = runs.at(-1);
    if (last?.font === font) last.text += char;
    else runs.push({ font, text: char });
  }
  return runs;
}

function write(
  pdf: PDFKit.PDFDocument,
  text: string,
  family: Family,
  options: PDFKit.Mixins.TextOptions,
): PDFKit.PDFDocument {
  const runs = fontRuns(text, family);
  runs.forEach((run, index) => {
    pdf.font(run.font).text(run.text, { ...options, continued: index < runs.length - 1 });
  });
  return pdf;
}

export function registerFonts(pdf: PDFKit.PDFDocument): void {
  for (const [name, file] of Object.entries(FONTS)) pdf.registerFont(name, file);
}

function textOf(token: Token): string {
  if (token.type === "br") return "\n";
  if (token.type === "html") return "";
  if (token.type === "image") return (token as Tokens.Image).text;
  const node = token as { tokens?: Token[]; text?: string };
  return node.tokens?.map(textOf).join("") ?? node.text ?? "";
}

function renderBlocks(pdf: PDFKit.PDFDocument, tokens: Token[], indent = 0): void {
  for (const token of tokens) {
    if (token.type === "space" || token.type === "html") continue;
    if (token.type === "list") {
      const list = token as Tokens.List;
      list.items.forEach((item, index) => {
        const marker = list.ordered ? `${Number(list.start) + index}.` : "•";
        const first = item.tokens[0];
        if (first === undefined) return;
        pdf.font("body").fontSize(10.5).fillColor("#202832");
        write(pdf, `${marker}  ${textOf(first)}`, "body", { indent: indent + 12, lineGap: 2 });
        renderBlocks(pdf, item.tokens.slice(1), indent + 12);
      });
      pdf.moveDown(0.4);
      continue;
    }
    if (token.type === "blockquote") {
      renderBlocks(pdf, (token as Tokens.Blockquote).tokens, indent + 12);
      continue;
    }
    const text = textOf(token);
    if (text.trim() === "") continue;
    if (token.type === "heading") {
      const top = (token as Tokens.Heading).depth === 1;
      pdf
        .font("heading")
        .fontSize(top ? 21 : 13)
        .fillColor("#182b41");
      if (pdf.y + pdf.heightOfString(text) + 24 > pdf.page.maxY()) pdf.addPage();
      write(pdf, text, "heading", { indent, lineGap: 2 }).moveDown(0.35);
    } else {
      pdf.font("body").fontSize(10.5).fillColor("#202832");
      write(pdf, text, "body", { indent, lineGap: 2 }).moveDown(0.6);
    }
  }
}

/** Render the fixed document template. Only text reaches PDFKit. */
export function renderApplierPdf(
  source: string,
  title: "Resume" | "Cover letter",
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size: "LETTER", margin: 48, info: { Title: title } });
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
    try {
      registerFonts(pdf);
      renderBlocks(pdf, markdown.lexer(source));
      pdf.end();
    } catch (error) {
      pdf.destroy();
      reject(error);
    }
  });
}
