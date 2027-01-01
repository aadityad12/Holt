/** Result against usage, one named point for each setup. */
import { useLayoutEffect, useRef, useState } from "react";
import { usePhone } from "../phone.js";
import type { Row, Usage } from "./answer.js";
import { Fold, Segments } from "./common.js";
import {
  formatDollars,
  formatDuration,
  formatPlan,
  formatRate,
  formatTokens,
  listOf,
} from "./format.js";
import { placePoints, RADIUS, ticksTo } from "./plot.js";

const AXES: readonly {
  id: Usage;
  label: string;
  wide?: string;
  title: string;
  format: (value: number) => string;
}[] = [
  { id: "cost", label: "API cost", title: "API cost of a run", format: formatDollars },
  { id: "tokens", label: "Tokens", title: "Tokens of a run", format: formatTokens },
  {
    id: "limit5h",
    label: "5-hour",
    wide: " limit",
    title: "Share of the 5-hour limit a run uses",
    format: formatPlan,
  },
  {
    id: "limit7d",
    label: "Weekly",
    wide: " limit",
    title: "Share of the weekly limit a run uses",
    format: formatPlan,
  },
  { id: "time", label: "Time", title: "Time of a run", format: formatDuration },
];

/** The width the chart has: measured before the first paint, then kept current. */
function useWidth() {
  const box = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return undefined;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { box, width };
}

const isKnown = (row: Row, { id }: (typeof AXES)[number]) => row.score !== null && row[id] !== null;

/** Folded away, and absent where no usage has two setups to compare. */
export function TradeoffChart({ rows }: { rows: readonly Row[] }) {
  const [open, setOpen] = useState(false);
  const axes = AXES.filter((axis) => rows.filter((row) => isKnown(row, axis)).length > 1);
  return axes.length === 0 ? null : (
    <Fold label="Result vs. usage" onOpen={setOpen}>
      {/* A closed plot has no width to measure. */}
      {open ? <Plot rows={rows} axes={axes} /> : null}
    </Fold>
  );
}

function Plot({ rows, axes }: { rows: readonly Row[]; axes: readonly (typeof AXES)[number][] }) {
  const [picked, setPicked] = useState<Usage>();
  const [active, setActive] = useState<string>();
  const { box, width } = useWidth();
  const phone = usePhone();
  const axis = axes.find(({ id }) => id === picked) ?? axes[0]!;
  const known = rows.filter((row) => isKnown(row, axis));
  const unknown = rows.filter((row) => row.score !== null && row[axis.id] === null);
  const height = phone ? 280 : 320;
  const area = { left: 46, right: width - 18, top: 16, bottom: height - 30 };
  // Round minutes, not round milliseconds.
  const unit = axis.id === "time" ? 60_000 : 1;
  const ticks = ticksTo(Math.max(0, ...known.map((row) => row[axis.id]!)) / unit).map(
    (tick) => tick * unit,
  );
  const max = ticks.at(-1)!;
  const points = placePoints(
    known.map((row) => ({ key: row.key, name: row.name, x: row[axis.id]!, y: row.score! })),
    max,
    area,
  );
  const shown = known.find(({ key }) => key === active);
  // The narrowest ticks stay readable: every other one on a phone.
  const everyTick = phone && ticks.length > 4 ? 2 : 1;

  return (
    <figure className="arena-chart" aria-label="Result vs. usage">
      <Segments
        label="Usage measured as"
        options={axes.map(({ id, label, wide = "" }) => ({
          id,
          text: (
            <>
              {label}
              <span className="arena-wide-only">{wide}</span>
            </>
          ),
        }))}
        value={axis.id}
        onPick={setPicked}
      />
      <div ref={box}>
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
          {points.map(({ key, name, x, y, cx, cy, label }) => (
            <g
              key={key}
              className="arena-point"
              data-active={key === active}
              role="img"
              tabIndex={0}
              aria-label={`${name}: result ${formatRate(y)}, ${axis.format(x)} a run`}
              onPointerEnter={() => setActive(key)}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") setActive(undefined);
              }}
              onFocus={() => setActive(key)}
              onBlur={() => setActive(undefined)}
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
      </div>
      <figcaption>
        <p className="arena-chart-readout">
          {shown === undefined ? (
            "Higher scores are better. Lower usage is farther left."
          ) : (
            <>
              <strong>{shown.name}</strong>: result {formatRate(shown.score!)},{" "}
              {axis.format(shown[axis.id]!)} a run.
            </>
          )}
        </p>
        {unknown.length === 0 ? null : <p>No reading: {listOf(unknown.map(({ name }) => name))}</p>}
      </figcaption>
    </figure>
  );
}
