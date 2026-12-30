import { connect } from "node:net";
import { LATEX_SOURCE_BYTES, type LatexError, type LatexErrorCode } from "@holt/shared";
import { z } from "zod";

/** The socket of holt-latex.socket (deploy/systemd), which only the holt user can open. */
export const LATEX_SOCKET = "/run/holt-latex/sock";

/** Longer than the compiler's own limits, which answer first with a reason. */
const ANSWER_TIMEOUT_MS = 60_000;
const MAX_WAITING = 8;
const MAX_HEADER_BYTES = 4096;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_SYNCTEX_BYTES = 4 * 1024 * 1024;

const UNAVAILABLE = "The LaTeX compiler is not available on this machine. Nothing was compiled.";
const BROKEN = "The LaTeX compiler stopped without an answer. Try again.";

const answerSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    pages: z.number().int().positive(),
    passes: z.number().int().positive(),
    pdf_bytes: z.number().int().positive().max(MAX_PDF_BYTES),
    synctex_bytes: z.number().int().nonnegative().max(MAX_SYNCTEX_BYTES),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(["sandbox", "request", "tex", "timeout", "limit"]),
    message: z.string().min(1).max(500),
    line: z.number().int().nonnegative().nullable(),
  }),
]);

export type LatexResult =
  | {
      ok: true;
      pdf: Buffer;
      pages: number;
      /** The gzipped SyncTeX file, when it was asked for and the document allows it. */
      synctex: Buffer | null;
    }
  | { ok: false; error: LatexError };

export interface LatexCompileOptions {
  /** Also return the SyncTeX file, which maps places in the PDF to lines of the source. */
  synctex?: boolean;
  /** Ends the compile. The promise then rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface LatexCompiler {
  /** Never rejects for anything wrong with the document or the compiler: that is a result. */
  compile(source: string, options?: LatexCompileOptions): Promise<LatexResult>;
}

function failed(code: LatexErrorCode, message: string, line: number | null = null): LatexResult {
  return { ok: false, error: { code, message, line } };
}

/**
 * Compiles LaTeX in the sandbox of holt-latex@.service, one document at a time. There is no
 * other way to compile: without that service every call answers `unavailable`.
 */
export function createLatexCompiler(
  options: { socketPath?: string; timeoutMs?: number } = {},
): LatexCompiler {
  const socketPath = options.socketPath ?? LATEX_SOCKET;
  const timeoutMs = options.timeoutMs ?? ANSWER_TIMEOUT_MS;
  let waiting = 0;
  let last: Promise<unknown> = Promise.resolve();
  return {
    async compile(source, { synctex = false, signal } = {}) {
      signal?.throwIfAborted();
      const data = Buffer.from(source, "utf8");
      if (data.length > LATEX_SOURCE_BYTES) {
        return failed("limit", "The document is too large to compile.");
      }
      if (waiting >= MAX_WAITING) {
        return failed("busy", "Other documents are being compiled. Try again in a moment.");
      }
      waiting += 1;
      const waitTurn = async (): Promise<LatexResult> => {
        const previous = last;
        if (signal !== undefined) {
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason as Error);
              return;
            }
            const onAbort = () => reject(signal.reason as Error);
            signal.addEventListener("abort", onAbort, { once: true });
            void previous.finally(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        } else {
          await previous;
        }
        signal?.throwIfAborted();
        return ask(socketPath, data, synctex, timeoutMs, signal);
      };
      const turn = waitTurn();
      last = turn.catch(() => undefined);
      try {
        return await turn;
      } finally {
        waiting -= 1;
      }
    },
  };
}

/** One request and its answer: a JSON line, then the files whose sizes it gives. */
function ask(
  socketPath: string,
  source: Buffer,
  synctex: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<LatexResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let header: { end: number; answer: z.infer<typeof answerSchema> } | undefined;
    const socket = connect(socketPath);
    const finish = (result: LatexResult): void => {
      cleanUp();
      resolve(result);
    };
    const abort = (): void => {
      cleanUp();
      reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    const timer = setTimeout(
      () => finish(failed("timeout", "Compiling took too long and was stopped.")),
      timeoutMs,
    );
    // Closing the connection also ends the compile on the other side.
    const cleanUp = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.destroy();
    };
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ v: 1, bytes: source.length, synctex })}\n`);
      socket.write(source);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const missing = ["ENOENT", "ECONNREFUSED", "EACCES", "ENOTSOCK"].includes(error.code ?? "");
      finish(failed("unavailable", missing ? UNAVAILABLE : BROKEN));
    });
    socket.on("close", () => finish(failed("unavailable", BROKEN)));
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (header === undefined) {
        const start = Buffer.concat(chunks);
        const end = start.indexOf(0x0a);
        if (end < 0 && start.length <= MAX_HEADER_BYTES) return;
        const answer = end < 0 ? undefined : parseAnswer(start.toString("utf8", 0, end));
        if (answer === undefined) return finish(failed("unavailable", BROKEN));
        header = { end: end + 1, answer };
      }
      const { answer, end } = header;
      if (!answer.ok) {
        if (answer.code === "sandbox") return finish(failed("unavailable", answer.message));
        const code = answer.code === "request" ? "unavailable" : answer.code;
        return finish(failed(code, answer.message, answer.line === 0 ? null : answer.line));
      }
      const total = end + answer.pdf_bytes + answer.synctex_bytes;
      if (received < total) return;
      const body = Buffer.concat(chunks);
      const pdf = body.subarray(end, end + answer.pdf_bytes);
      if (received > total || !pdf.toString("latin1", 0, 5).startsWith("%PDF-")) {
        return finish(failed("unavailable", BROKEN));
      }
      const trace = body.subarray(end + answer.pdf_bytes, total);
      finish({ ok: true, pdf, pages: answer.pages, synctex: trace.length > 0 ? trace : null });
    });
  });
}

function parseAnswer(line: string): z.infer<typeof answerSchema> | undefined {
  try {
    return answerSchema.parse(JSON.parse(line));
  } catch {
    return undefined;
  }
}
