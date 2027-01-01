/** One line of numbers for each setup. On a phone each is a small block. */
import type { ReactNode } from "react";
import type { Row, Usage } from "./answer.js";
import { ArenaLink } from "./common.js";
import {
  formatDollars,
  formatDuration,
  formatPlan,
  formatRate,
  formatTokens,
  plural,
} from "./format.js";

function Value({
  row,
  usage,
  format,
}: {
  row: Row;
  usage: Usage;
  format: (value: number) => string;
}): ReactNode {
  const value = row[usage];
  const known = row.readings?.[usage] ?? row.runs;
  return value === null ? (
    <span className="arena-blank">
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">Unknown</span>
    </span>
  ) : (
    <>
      {format(value)}
      {known < row.runs ? (
        <span className="arena-note">
          {" "}
          {known} of {plural(row.runs, "run")}
        </span>
      ) : null}
    </>
  );
}

interface Column {
  label: string;
  /** Always, unless this says otherwise. */
  isShown?: (rows: readonly Row[], hasCases: boolean) => boolean;
  cell: (row: Row) => ReactNode;
}

const isGraded = (rows: readonly Row[]) => rows.some(({ score }) => score !== null);

const RESULT: readonly Column[] = [
  {
    label: "Tests passed",
    isShown: (rows, hasCases) => hasCases && isGraded(rows),
    cell: ({ score, cases }) =>
      cases !== undefined
        ? `${cases.passed} of ${cases.total}`
        : score === null
          ? "–"
          : formatRate(score),
  },
  {
    label: "Successful runs",
    // Of one run, the tests passed say it.
    isShown: (rows) => isGraded(rows) && rows.every(({ cases }) => cases === undefined),
    cell: (row) => row.passed ?? "–",
  },
  { label: "Runs", isShown: (rows) => !isGraded(rows), cell: (row) => row.runs },
  { label: "API cost", cell: (row) => <Value row={row} usage="cost" format={formatDollars} /> },
  { label: "Time", cell: (row) => <Value row={row} usage="time" format={formatDuration} /> },
];

export const USAGE: readonly Column[] = [
  { label: "Tokens", cell: (row) => <Value row={row} usage="tokens" format={formatTokens} /> },
  {
    label: "5-hour limit",
    isShown: (rows) => rows.some(({ limit5h }) => limit5h !== null),
    cell: (row) => <Value row={row} usage="limit5h" format={formatPlan} />,
  },
  {
    label: "Weekly limit",
    isShown: (rows) => rows.some(({ limit7d }) => limit7d !== null),
    cell: (row) => <Value row={row} usage="limit7d" format={formatPlan} />,
  },
];

export function ResultTable({
  rows,
  caption,
  columns = RESULT,
  hasCases = true,
}: {
  rows: readonly Row[];
  caption: string;
  columns?: readonly Column[];
  /** False when a run is only known to have passed or not. */
  hasCases?: boolean;
}) {
  const shown = columns.filter(({ isShown }) => isShown?.(rows, hasCases) ?? true);
  return (
    <div className="arena-frame">
      <table className="arena-table arena-table--numbers">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Setup</th>
            {shown.map(({ label }) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row">
                {row.name}
                {row.trouble === undefined || columns !== RESULT ? null : row.troubleTo ===
                  undefined ? (
                  <span className="arena-note">{row.trouble}</span>
                ) : (
                  <ArenaLink to={row.troubleTo} className="arena-note arena-trouble-link">
                    {row.trouble}
                  </ArenaLink>
                )}
              </th>
              {row.note !== undefined ? (
                <td colSpan={shown.length} className="arena-quiet">
                  {row.note}
                </td>
              ) : (
                shown.map(({ label, cell }) => (
                  <td key={label} data-label={label}>
                    {cell(row)}
                  </td>
                ))
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
