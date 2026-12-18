import { fileURLToPath } from "node:url";
import { Marked, type Token, type Tokens } from "marked";
import PDFDocument from "pdfkit";

const FONT = fileURLToPath(
  import.meta.resolve("@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff"),
);
const BOLD = fileURLToPath(
  import.meta.resolve("@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff"),
);
const markdown = new Marked({ gfm: false });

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
        pdf
          .font("body")
          .fontSize(10.5)
          .fillColor("#202832")
          .text(`${marker}  ${textOf(first)}`, {
            indent: indent + 12,
            lineGap: 2,
          });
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
      pdf.text(text, { indent, lineGap: 2 }).moveDown(0.35);
    } else {
      pdf.font("body").fontSize(10.5).fillColor("#202832");
      pdf.text(text, { indent, lineGap: 2 }).moveDown(0.6);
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
      pdf.registerFont("body", FONT);
      pdf.registerFont("heading", BOLD);
      renderBlocks(pdf, markdown.lexer(source));
      pdf.end();
    } catch (error) {
      pdf.destroy();
      reject(error);
    }
  });
}
