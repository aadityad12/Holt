import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/** The largest LaTeX document Holt compiles, in UTF-8 bytes. The compiler has the same limit. */
export const LATEX_SOURCE_BYTES = 512 * 1024;

/**
 * Why a document has no PDF. `tex`: LaTeX found an error in it. `timeout` and `limit`: it ran
 * into a limit of the compiler. `busy`: other documents are waiting. `unavailable`: there is
 * no compiler, or its sandbox is not complete, and nothing was compiled.
 */
export const latexErrorCodeSchema = z.enum(["tex", "timeout", "limit", "busy", "unavailable"]);
export type LatexErrorCode = z.infer<typeof latexErrorCodeSchema>;

export const latexErrorSchema = z.strictObject({
  code: latexErrorCodeSchema,
  /** Plain text. A document can influence what it says, so it is shown as text only. */
  message: z.string().min(1).max(500),
  /** The line of the document, from 1, when LaTeX names one. */
  line: z.number().int().positive().nullable(),
});
export type LatexError = z.infer<typeof latexErrorSchema>;
