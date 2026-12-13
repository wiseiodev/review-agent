"use client";

import { type CSSProperties, type PointerEvent, useState } from "react";
import {
  type Chart,
  format,
  formatTick,
  shortNames,
  type Unit,
} from "../_lib/chart";

const SECONDS = [
  60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800,
  345600, 604800, 1209600, 2592000,
];

/** The axis values from zero, at most five of them, that cover `max`. */
export function ticks(unit: Unit, max: number): number[] {
  if (unit === "percent") return [0, 25, 50, 75, 100];
  if (max <= 0) return [0, 1];
  let step: number;
  if (unit === "seconds") {
    step = SECONDS.find((s) => max / s <= 4) ?? Math.ceil(max / 4);
  } else {
    const size = 10 ** Math.floor(Math.log10(max / 4));
    step = [1, 2, 5, 10].map((n) => n * size).find((s) => max / s <= 4) ?? max;
    if (unit === "count") step = Math.max(1, Math.ceil(step));
  }
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

// Five labels fit a panel or a phone on one line, and fifteen fit a wide
// panel on a desktop. globals.css shows one of the two sets.
function labelClass(count: number, i: number, wide: boolean) {
  const narrowSet = i % Math.ceil(count / 5) === 0;
  if (!wide) return narrowSet ? "" : null;
  const wideSet = i % Math.ceil(count / 15) === 0;
  if (narrowSet && wideSet) return "";
  return narrowSet ? "narrow-only" : wideSet ? "wide-only" : null;
}

// Each run of columns that have a value, so a column without one is a gap.
function runs(values: (number | null)[]): [number, number][][] {
  const result: [number, number][][] = [];
  let open = false;
  values.forEach((value, i) => {
    if (value === null) {
      open = false;
      return;
    }
    if (!open) result.push([]);
    open = true;
    result.at(-1)?.push([i, value]);
  });
  return result;
}

export function Plot({
  chart,
  label,
  wide = false,
}: {
  chart: Chart;
  label: string;
  wide?: boolean;
}) {
  const { columns, series, unit, kind, reference } = chart;
  const [active, setActive] = useState<number | null>(null);
  const size = columns.length;
  const totals = columns.map((_, i) =>
    series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0),
  );
  // A column whose only values are unknown has no total.
  const total = (i: number) =>
    totals[i] === 0 && series.some((s) => s.values[i] === null)
      ? null
      : totals[i];
  const axis = ticks(unit, Math.max(0, ...totals, reference ?? 0));
  const top = axis[axis.length - 1];
  const x = (i: number) => ((i + 0.5) / size) * 100;
  const y = (value: number) => (value / top) * 100;

  const point = (event: PointerEvent<HTMLInputElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = Math.floor(((event.clientX - box.left) / box.width) * size);
    setActive(Math.min(size - 1, Math.max(0, at)));
  };
  // The names that have a value in a column, with the top of the bar first.
  const parts = (i: number) =>
    series.filter((s) => s.values[i] !== 0 || series.length === 1).reverse();
  const reading = (i: number) => {
    if (series.length > 1) {
      return [
        `Total ${format(unit, total(i))}`,
        ...parts(i).map((s) => `${s.name} ${format(unit, s.values[i])}`),
      ].join(", ");
    }
    const value = series[0]?.values[i] ?? null;
    return value === null ? "no data" : format(unit, value);
  };
  const shown = active ?? size - 1;
  const names = new Map(
    shortNames(series.map((s) => s.name)).map((name, i) => [
      series[i].name,
      name,
    ]),
  );
  // The tip stands beside the column, on the side with more room.
  const beside = (i: number): CSSProperties => {
    const half = kind === "bars" ? 50 / size : 0;
    const [left, right] = [x(i) - half, 100 - x(i) - half];
    return left < right
      ? {
          left: `calc(${100 - right}% + 8px)`,
          maxWidth: `calc(${right}% + 8px)`,
        }
      : {
          right: `calc(${100 - left}% + 8px)`,
          maxWidth: `calc(${left}% + 8px)`,
        };
  };

  return (
    <div className="plot">
      <div className="plot-axis" aria-hidden="true">
        {axis.map((value) => (
          <span key={value} style={{ bottom: `${y(value)}%` }}>
            {formatTick(unit, value)}
          </span>
        ))}
      </div>
      <div className="plot-area">
        {axis.map((value) => (
          <i
            key={value}
            className={value === 0 ? "plot-line base" : "plot-line"}
            style={{ bottom: `${y(value)}%` }}
          />
        ))}
        {active !== null && (
          <i
            className={kind === "bars" ? "plot-band" : "plot-crosshair"}
            style={
              kind === "bars"
                ? { left: `${(active / size) * 100}%`, width: `${100 / size}%` }
                : { left: `${x(active)}%` }
            }
          />
        )}
        {kind === "bars" ? (
          <div className="plot-bars">
            {columns.map((column, i) => (
              <div key={column} className="plot-bar">
                {series.map((s) =>
                  s.values[i] ? (
                    <span
                      key={s.name}
                      style={{
                        height: `${y(s.values[i])}%`,
                        background: s.color,
                      }}
                    />
                  ) : null,
                )}
              </div>
            ))}
          </div>
        ) : (
          series.map((s) => (
            <div key={s.name} className="plot-series">
              <svg
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {runs(s.values).map((run) => {
                  const path = run
                    .map(([i, value]) => `${x(i)},${100 - y(value)}`)
                    .join(" L");
                  const [start, end] = [run[0][0], run[run.length - 1][0]];
                  return (
                    <g key={start}>
                      <path
                        d={`M${x(start)},100 L${path} L${x(end)},100 Z`}
                        fill={s.color}
                        opacity="0.1"
                      />
                      <path
                        d={`M${path}`}
                        fill="none"
                        stroke={s.color}
                        strokeWidth="2"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    </g>
                  );
                })}
              </svg>
              {runs(s.values).flatMap((run) =>
                run.map(([i, value]) =>
                  run.length === 1 || i === active ? (
                    <i
                      key={i}
                      className="plot-dot"
                      style={{
                        left: `${x(i)}%`,
                        bottom: `${y(value)}%`,
                        background: s.color,
                      }}
                    />
                  ) : null,
                ),
              )}
            </div>
          ))
        )}
        {typeof reference === "number" && (
          <i
            className="plot-reference"
            style={{ bottom: `${y(reference)}%` }}
          />
        )}
        {/* A slider reads the columns with a keyboard, a pointer, and touch. */}
        <input
          type="range"
          min={0}
          max={Math.max(0, size - 1)}
          value={shown}
          aria-label={`${label}, value for each date`}
          aria-valuetext={`${columns[shown]}: ${reading(shown)}`}
          onChange={(event) => setActive(event.currentTarget.valueAsNumber)}
          onFocus={() => setActive(shown)}
          onBlur={() => setActive(null)}
          onPointerMove={point}
          onPointerDown={point}
          onPointerLeave={() => setActive(null)}
        />
        {active !== null && (
          <div className="plot-tip" aria-hidden="true" style={beside(active)}>
            <b>{columns[active]}</b>
            {parts(active).map((s) => (
              <span key={s.name} className="plot-tip-row">
                <i style={{ background: s.color }} />
                <span>{names.get(s.name)}</span>
                <strong>{format(unit, s.values[active])}</strong>
              </span>
            ))}
            {series.length > 1 && (
              <span className="plot-tip-row total">
                <i />
                <span>Total</span>
                <strong>{format(unit, total(active))}</strong>
              </span>
            )}
          </div>
        )}
      </div>
      <div className="plot-labels" aria-hidden="true">
        {columns.map((column, i) => {
          const name = labelClass(size, i, wide);
          return name === null ? null : (
            <span key={column} className={name} style={{ left: `${x(i)}%` }}>
              {column}
            </span>
          );
        })}
      </div>
      {(series.length > 1 || typeof reference === "number") && (
        <ul className="plot-key">
          {series.length > 1 &&
            series.map((s) => (
              <li key={s.name}>
                <i className="swatch" style={{ background: s.color }} />
                {names.get(s.name)}
              </li>
            ))}
          {typeof reference === "number" && (
            <li>
              <i className="dashes" /> Whole period: {format(unit, reference)}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
