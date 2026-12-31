/** One line of numbers for each setup, the best result first. On a phone each is a small block. */
import type { ReactNode } from "react";
import type { Row } from "./answer.js";
import {
  formatCount,
  formatDollars,
  formatDuration,
  formatPlan,
  formatRate,
  formatTokens,
} from "./format.js";

function Value({
  value,
  format,
}: {
  value: number | null;
  format: (value: number) => string;
}): ReactNode {
  return value === null ? (
    <span className="arena-blank">
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">Unknown</span>
    </span>
  ) : (
    format(value)
  );
}

interface Column {
  label: string;
  /** Left out when no row has it. */
  isKnown?: (row: Row) => boolean;
  cell: (row: Row) => ReactNode;
}

const COLUMNS: readonly Column[] = [
  { label: "Runs passed", isKnown: (row) => row.passed !== null, cell: (row) => row.passed ?? "–" },
  {
    label: "Votes won",
    isKnown: ({ votes }) => votes.won + votes.lost + votes.tied > 0,
    cell: ({ votes }) => `${votes.won} of ${votes.won + votes.lost + votes.tied}`,
  },
  { label: "Cost", cell: (row) => <Value value={row.cost} format={formatDollars} /> },
  { label: "Tokens", cell: (row) => <Value value={row.tokens} format={formatTokens} /> },
  { label: "5-hour limit", cell: (row) => <Value value={row.limit5h} format={formatPlan} /> },
  { label: "Weekly limit", cell: (row) => <Value value={row.limit7d} format={formatPlan} /> },
  { label: "Time", cell: (row) => <Value value={row.time} format={formatDuration} /> },
  {
    label: "Lines changed",
    isKnown: (row) => row.lines !== null,
    cell: (row) => <Value value={row.lines} format={formatCount} />,
  },
];

export function ResultTable({
  rows,
  caption,
  active,
  onActive,
}: {
  rows: readonly Row[];
  caption: string;
  active?: string | undefined;
  onActive?: (key: string | undefined) => void;
}) {
  const isTested = rows.some(({ score }) => score !== null);
  const columns = COLUMNS.filter(({ isKnown }) => isKnown === undefined || rows.some(isKnown));
  return (
    <div className="arena-frame">
      <table className="arena-table arena-table--numbers">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Setup</th>
            {isTested ? <th scope="col">Result</th> : null}
            {columns.map(({ label }) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              data-active={row.key === active}
              onPointerEnter={() => onActive?.(row.key)}
              onPointerLeave={() => onActive?.(undefined)}
            >
              <th scope="row">{row.name}</th>
              {isTested ? (
                <td className="arena-result">
                  <Value value={row.score} format={formatRate} />
                </td>
              ) : null}
              {columns.map(({ label, cell }) => (
                <td key={label} data-label={label}>
                  {cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
