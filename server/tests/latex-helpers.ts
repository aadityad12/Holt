import type {
  LatexCompileOptions,
  LatexCompiler,
  LatexResult,
} from "../src/applier/latex/compiler.js";

/** A PDF as far as Holt looks at one. Holds its number, so that two of them differ. */
export const compiled = (nth: number, pages = 1): LatexResult => ({
  ok: true,
  pdf: Buffer.from(`%PDF-1.5 made-up ${nth}`),
  pages,
  synctex: Buffer.from([0x1f, 0x8b, nth]),
});
export const refused = (
  code: "tex" | "busy" | "unavailable" = "tex",
  line: number | null = 7,
): LatexResult => ({
  ok: false,
  error: { code, message: code === "tex" ? "Undefined control sequence." : "Not now.", line },
});

/** Stands in for the compiler's socket: every document compiles to one page unless told so. */
export class FakeLatexCompiler implements LatexCompiler {
  /** Every source it was given, in order. */
  readonly sources: string[] = [];
  answer: (source: string, nth: number) => LatexResult | Promise<LatexResult> = (_, nth) =>
    compiled(nth);

  async compile(source: string, { signal }: LatexCompileOptions = {}): Promise<LatexResult> {
    signal?.throwIfAborted();
    this.sources.push(source);
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
      void Promise.resolve(this.answer(source, this.sources.length)).then(resolve, reject);
    });
  }
}
