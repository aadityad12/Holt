import { useEffect, useState } from "react";
import { ApiResponseError } from "../../api.js";
import { errorText, fetchFile } from "../data.js";
import { LatexDocument, type CompiledPdf, type LatexDocumentProps } from "./LatexDocument.js";

/** Where Holt keeps a PDF, and what to call it once it is downloaded. */
export interface StoredPdf {
  path: string;
  pages: number;
  fileName: string;
}

export async function loadPdf(
  { path, pages, fileName }: StoredPdf,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<CompiledPdf> {
  const response = await fetchFile(path, onUnauthorized, signal);
  return { pdf: new Uint8Array(await response.arrayBuffer()), pages, fileName };
}

/**
 * A LaTeX document that Holt keeps. Its PDF is loaded once, when it is first shown: what a
 * compile gives after that stays in the document. Another `key` starts again.
 */
export function StoredLatex({
  stored,
  onUnauthorized,
  ...props
}: Omit<LatexDocumentProps, "compiled"> & {
  stored: StoredPdf | null;
  onUnauthorized: () => void;
}) {
  const [first] = useState(stored);
  const [compiled, setCompiled] = useState<CompiledPdf | null | undefined>(
    first === null ? null : undefined,
  );
  const [error, setError] = useState("");

  useEffect(() => {
    if (first === null || compiled !== undefined || error !== "") return undefined;
    const controller = new AbortController();
    void loadPdf(first, onUnauthorized, controller.signal).then(
      (pdf) => {
        if (!controller.signal.aborted) setCompiled(pdf);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        // There is none, for example because the compiler is not there: the source still is.
        if (failure instanceof ApiResponseError && failure.status === 404) setCompiled(null);
        else setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [first, compiled, error, onUnauthorized]);

  if (compiled !== undefined) return <LatexDocument {...props} compiled={compiled} />;
  if (error === "") return <p role="status">Loading the PDF…</p>;
  const firstError = props.firstError ?? { code: "unavailable", message: error, line: null };
  return <LatexDocument {...props} compiled={null} firstError={firstError} />;
}
