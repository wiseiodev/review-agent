import { duration, usd } from "./format";

// The chart data that a page gives to its panels. The browser loads this file,
// so it imports no database code.

export type Unit = "count" | "ratio" | "percent" | "seconds" | "usd";

export interface Series {
  name: string;
  color: string;
  // One value for each column. Null means that the column has no data, which
  // is not the same as zero.
  values: (number | null)[];
}

export interface Chart {
  kind: "bars" | "line";
  unit: Unit;
  columns: string[];
  series: Series[];
  // The value for the whole period, drawn across a line chart.
  reference?: number | null;
}

export interface Rank {
  name: string;
  value: string;
  // The page with the rows behind the value.
  href?: string;
  // The count behind a rate or an average.
  sample?: string;
}

export interface Delta {
  text: string;
  tone: "good" | "bad" | "plain";
}

/** One view of a chart panel: its large value, its plot, and its ranking. */
export interface Measure {
  key: string;
  label: string;
  value: string;
  detail?: string;
  delta?: Delta | null;
  chart: Chart;
  ranking: Rank[];
  // The rows that the ranking leaves out.
  more: number;
}

export function format(unit: Unit, value: number | null): string {
  if (unit === "usd") return usd(value);
  if (value === null) return "—";
  if (unit === "seconds") return duration(value);
  if (unit === "percent") {
    return value > 0 && value < 0.5 ? "<1%" : `${Math.round(value)}%`;
  }
  if (unit === "ratio") return value.toFixed(1);
  return value.toLocaleString("en-US");
}

/** An axis value, without the empty part of a duration such as "2h 0m". */
export const formatTick = (unit: Unit, value: number) =>
  value === 0 && unit !== "percent"
    ? "0"
    : format(unit, value)
        .replace(/ 0[ms]$/, "")
        .replace(/\.00$/, "");

/** The names without their owner, when each repository has the same one. */
export function shortNames(names: string[]): string[] {
  const owners = new Set(
    names.flatMap((name) => (name.includes("/") ? name.split("/")[0] : [])),
  );
  return owners.size === 1
    ? names.map((name) => name.slice(name.indexOf("/") + 1))
    : names;
}
