import type { ApplierFormat } from "@holt/shared";
import { SafeMarkdown } from "../components/SafeMarkdown.js";

/**
 * Shows one document of a role, and the only place that does. The PDF viewer of a LaTeX
 * version goes in the `latex` branch; until then its source is shown.
 */
export function DocumentView({ format, text }: { format: ApplierFormat; text: string }) {
  if (format === "latex") {
    return (
      <pre className="applier-source" tabIndex={0} aria-label="LaTeX source">
        {text}
      </pre>
    );
  }
  return (
    <div className="applier-paper">
      <SafeMarkdown>{text}</SafeMarkdown>
    </div>
  );
}
