import type { CSSProperties } from "react";

/**
 * Says that this Holt runs made-up data (`pnpm demo`, docs/demo.md). Only a build made with
 * VITE_HOLT_DEMO=1 renders it; in any other build the label and its text are left out.
 */
export const IS_DEMO = import.meta.env.VITE_HOLT_DEMO === "1";

const STYLE: CSSProperties = {
  gridArea: "1 / 1 / 2 / -1",
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "3px 12px",
  borderBottom: "1px solid var(--line)",
  background: "var(--surface-alt)",
  color: "var(--muted)",
  font: "600 12px/18px var(--font)",
  letterSpacing: "0.02em",
};

export function DemoLabel() {
  return (
    <div role="note" aria-label="Demo: made-up data, nothing is sent" style={STYLE}>
      Demo · made-up data, nothing is sent
    </div>
  );
}
