/** Result against usage, one named point for each setup: which is good, and which is good enough for less. */
import { useEffect, useRef, useState } from "react";
import { usePhone } from "../phone.js";
import type { Row } from "./answer.js";
import {
  formatDollars,
  formatDuration,
  formatPlan,
  formatRate,
  formatTokens,
  listOf,
} from "./format.js";
import { placePoints, RADIUS, ticksTo } from "./plot.js";

const AXES = [
  {
    id: "cost",
    label: "Cost",
    title: "Cost of a run",
    less: "cheaper",
    unit: 1,
    format: formatDollars,
  },
  {
    id: "tokens",
    label: "Tokens",
    title: "Tokens of a run",
    less: "uses less",
    unit: 1,
    format: formatTokens,
  },
  {
    id: "limit5h",
    label: "5-hour limit",
    title: "Share of the 5-hour limit a run uses",
    less: "uses less",
    unit: 1,
    format: formatPlan,
  },
  {
    id: "limit7d",
    label: "Weekly limit",
    title: "Share of the weekly limit a run uses",
    less: "uses less",
    unit: 1,
    format: formatPlan,
  },
  {
    id: "time",
    label: "Time",
    title: "Time of a run",
    less: "faster",
    unit: 60_000,
    format: formatDuration,
  },
] as const;

/** The width the chart has, kept current. */
function useWidth() {
  const box = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    if (box.current === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  return { box, width };
}

export function TradeoffChart({
  rows,
  active,
  onActive,
}: {
  rows: readonly Row[];
  /** The setup that is pointed at, here or in the table. */
  active: string | undefined;
  onActive: (key: string | undefined) => void;
}) {
  const [picked, setPicked] = useState<(typeof AXES)[number]["id"]>("cost");
  const { box, width } = useWidth();
  const phone = usePhone();
  const axis = AXES.find(({ id }) => id === picked)!;
  const known = rows.filter((row) => row.score !== null && row[picked] !== null);
  const unknown = rows.filter((row) => row.score !== null && row[picked] === null);
  const height = phone ? 280 : 320;
  const area = { left: 46, right: width - 18, top: 16, bottom: height - 30 };
  const ticks = ticksTo(Math.max(0, ...known.map((row) => row[picked]!)) / axis.unit).map(
    (tick) => tick * axis.unit,
  );
  const max = ticks.at(-1)!;
  const points = placePoints(
    known.map((row) => ({ key: row.key, name: row.name, x: row[picked]!, y: row.score! })),
    max,
    area,
  );
  const beaten = points.some((point) => point.beaten);
  const shown = known.find(({ key }) => key === active);
  // The narrowest ticks stay readable: every other one on a phone.
  const everyTick = phone && ticks.length > 4 ? 2 : 1;

  return (
    <figure className="arena-chart" aria-label="Result against usage">
      <div className="arena-chart-head">
        <h3>Result against usage</h3>
        <div className="arena-segments" role="group" aria-label="Usage measured as">
          {AXES.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === picked}
              onClick={() => setPicked(id)}
            >
              {label.replace(" limit", "")}
              {label.endsWith(" limit") ? <span className="arena-wide-only"> limit</span> : null}
            </button>
          ))}
        </div>
      </div>
      <div ref={box}>
        {points.length === 0 ? (
          <p className="arena-chart-empty">
            {rows.some((row) => row.score !== null)
              ? "Holt has no reading of this for any setup here."
              : "No test result to draw yet."}
          </p>
        ) : (
          <svg width={width} height={height} role="group" aria-label={`${axis.title}, by result`}>
            <g className="arena-chart-grid" aria-hidden="true">
              {[0, 0.25, 0.5, 0.75, 1].map((rate) => {
                const y = area.bottom - rate * (area.bottom - area.top);
                return (
                  <g key={rate}>
                    <line x1={area.left} x2={area.right} y1={y} y2={y} data-base={rate === 0} />
                    <text x={area.left - 10} y={y} dy="0.32em" textAnchor="end">
                      {formatRate(rate)}
                    </text>
                  </g>
                );
              })}
              {ticks.map((tick, index) =>
                index % everyTick !== 0 ? null : (
                  <text
                    key={tick}
                    x={area.left + (tick / max) * (area.right - area.left)}
                    y={height - 10}
                    textAnchor={index === 0 ? "start" : index === ticks.length - 1 ? "end" : "middle"}
                  >
                    {axis.format(tick)}
                  </text>
                ),
              )}
            </g>
            {points.map(({ key, name, x, y, cx, cy, beaten: isBeaten, label }) => (
              <g
                key={key}
                className="arena-point"
                data-beaten={isBeaten}
                data-active={key === active}
                role="img"
                tabIndex={0}
                aria-label={`${name}: ${formatRate(y)} of tests passed, ${axis.format(x)} a run`}
                onPointerEnter={() => onActive(key)}
                onPointerLeave={(event) => {
                  if (event.pointerType === "mouse") onActive(undefined);
                }}
                onFocus={() => onActive(key)}
                onBlur={() => onActive(undefined)}
              >
                <circle className="arena-point-hit" cx={cx} cy={cy} r={16} />
                {label.leader ? (
                  <line
                    x1={cx}
                    y1={cy}
                    x2={label.x + (label.anchor === "start" ? -3 : 3)}
                    y2={label.y}
                  />
                ) : null}
                <circle className="arena-point-dot" cx={cx} cy={cy} r={RADIUS} />
                <text x={label.x} y={label.y} dy="0.32em" textAnchor={label.anchor}>
                  {label.text}
                </text>
              </g>
            ))}
          </svg>
        )}
      </div>
      <figcaption>
        <p className="arena-chart-readout">
          {shown === undefined ? (
            <>
              <strong>{axis.title}</strong> across, result up. Higher and further left is better.
            </>
          ) : (
            <>
              <strong>{shown.name}</strong>: {formatRate(shown.score!)} of tests passed,{" "}
              {axis.format(shown[picked]!)} a run.
            </>
          )}
        </p>
        {beaten ? (
          <p className="arena-chart-key">
            <svg
              width="14"
              height="14"
              aria-hidden="true"
              className="arena-point"
              data-beaten="true"
            >
              <circle className="arena-point-dot" cx="7" cy="7" r="5" />
            </svg>
            Another setup does at least as well and{" "}
            {axis.less === "uses less" ? axis.less : `is ${axis.less}`}
          </p>
        ) : null}
        {unknown.length === 0 || points.length === 0 ? null : (
          <p className="arena-chart-key">
            Not drawn, no reading: {listOf(unknown.map(({ name }) => name))}
          </p>
        )}
      </figcaption>
    </figure>
  );
}
