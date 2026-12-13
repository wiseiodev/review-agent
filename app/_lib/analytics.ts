import type { Severity } from "../../agent/lib/db/schema";
import { type Delta, format, type Measure, type Unit } from "./chart";
import {
  columns,
  type Filters,
  filterQuery,
  type Grain,
  startOf,
} from "./filters";
import { defectOutcomes, median, type Outcome } from "./overview";

export interface ReviewRow {
  id: string;
  repo: string;
  pr: number;
  author: string | null;
  startedAt: Date;
  costUsd: number | null;
  reviewerModel: string;
}

export interface FindingRow {
  id: string;
  reviewId: string;
  firstFindingId: string;
  status: string;
  dismissed: boolean;
  // Of the review that first found the defect.
  severity: Severity;
  repo: string;
  pr: number;
  author: string | null;
  foundAt: Date;
}

export interface Defect
  extends Pick<FindingRow, "severity" | "repo" | "pr" | "author" | "foundAt"> {
  id: string;
  // The review that first found it.
  reviewId: string;
  outcome: Outcome;
}

export interface MergeRow {
  repo: string;
  pr: number;
  author: string | null;
  openedAt: Date;
  mergedAt: Date;
}

const TOP = 4;
const LISTED = 5;
export const OTHER_COLOR = "var(--series-other)";
export const UNKNOWN = "Unknown";

export const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

const dayLabel = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});
const monthLabel = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  year: "numeric",
});

export const columnLabel = (grain: Grain, start: Date) =>
  (grain === "month" ? monthLabel : dayLabel).format(start);

export const prKey = (row: { repo: string; pr: number }) =>
  `${row.repo}#${row.pr}`;

// `better` names the direction that is an improvement, when one is.
type Better = "up" | "down";

function signed(difference: number, unit: string, better?: Better): Delta {
  const n = Math.round(difference);
  const sign = n > 0 ? "+" : n < 0 ? "−" : "";
  return {
    text: `${sign}${Math.abs(n)}${unit}`,
    tone:
      !better || n === 0
        ? "plain"
        : n > 0 === (better === "up")
          ? "good"
          : "bad",
  };
}

/** The change from the period before, or null with nothing to compare. */
export const change = (
  now: number | null,
  before: number | null,
  better?: Better,
): Delta | null =>
  now === null || before === null || before === 0
    ? null
    : signed(((now - before) / before) * 100, "%", better);

/** One row for each distinct defect, with its outcome over all its reports. */
export function defects(findings: readonly FindingRow[]): Defect[] {
  const rows = new Map(findings.map((f) => [f.firstFindingId, f]));
  return [...defectOutcomes(findings)].flatMap(
    ([id, { outcome, firstReviewId }]) => {
      const row = rows.get(id);
      if (!row || !firstReviewId) return [];
      const { severity, repo, pr, author, foundAt } = row;
      return [
        {
          id,
          reviewId: firstReviewId,
          severity,
          repo,
          pr,
          author,
          foundAt,
          outcome,
        },
      ];
    },
  );
}

/**
 * The color of each name, highest count first. The names past the fourth share
 * one color. The caller counts over a fixed window, so a filter never changes
 * the color of a name that it keeps.
 */
export const palette = (counts: Iterable<[string, number]>) =>
  new Map(
    [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name], i) => [
        name,
        i < TOP ? `var(--series-${i + 1})` : OTHER_COLOR,
      ]),
  );

interface Grouping<T> {
  filters: Filters;
  at: (row: T) => Date;
  name: (row: T) => string;
}

// The rows of each column, in the order of columns().
function byColumn<T>(rows: readonly T[], { filters, at }: Grouping<T>) {
  const starts = columns(filters);
  const index = new Map(starts.map((start, i) => [start.getTime(), i]));
  const cells: T[][] = starts.map(() => []);
  for (const row of rows) {
    const i = index.get(startOf(filters.grain, at(row)).getTime());
    if (i !== undefined) cells[i].push(row);
  }
  return {
    cells,
    labels: starts.map((start) => columnLabel(filters.grain, start)),
  };
}

function ranked(totals: Map<string, number | null>, unit: Unit) {
  const rows = [...totals].sort(
    (a, b) => (b[1] ?? -1) - (a[1] ?? -1) || a[0].localeCompare(b[0]),
  );
  return {
    ranking: rows.slice(0, LISTED).map(([name, value]) => ({
      name,
      value: format(unit, value),
    })),
    more: Math.max(0, rows.length - LISTED),
  };
}

const groupBy = <T>(rows: readonly T[], name: (row: T) => string) => {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(name(row));
    if (group) group.push(row);
    else groups.set(name(row), [row]);
  }
  return groups;
};

/**
 * Stacked columns with one segment for each name, and the total of each name.
 * The names that share the gray color are one segment.
 */
export function stacked<T>(
  rows: readonly T[],
  grouping: Grouping<T>,
  {
    unit,
    total,
    colors,
    others,
  }: {
    unit: Unit;
    total: (rows: T[]) => number | null;
    colors: Map<string, string>;
    others: string;
  },
): Pick<Measure, "chart" | "ranking" | "more"> {
  const { cells, labels } = byColumn(rows, grouping);
  const groups = groupBy(rows, grouping.name);
  const gray = [...groups.keys()].filter(
    (name) => (colors.get(name) ?? OTHER_COLOR) === OTHER_COLOR,
  );
  const segment = (name: string) =>
    gray.length > 1 && gray.includes(name) ? others : name;
  const order = [...colors.keys()];
  const names = [...new Set([...groups.keys()].map(segment))].sort(
    (a, b) =>
      (a === others ? order.length : order.indexOf(a)) -
      (b === others ? order.length : order.indexOf(b)),
  );
  return {
    chart: {
      kind: "bars",
      unit,
      columns: labels,
      series: names.map((name) => ({
        name,
        color: colors.get(name) ?? OTHER_COLOR,
        values: cells.map((cell) =>
          total(cell.filter((row) => segment(grouping.name(row)) === name)),
        ),
      })),
    },
    ...ranked(
      new Map([...groups].map(([name, group]) => [name, total(group)])),
      unit,
    ),
  };
}

/**
 * One line of a value that does not add up, such as a rate or a median. A
 * column without rows is a gap. The names with the most rows rank first, and
 * each one gives its count, because a rate over two findings says little.
 */
export function line<T>(
  rows: readonly T[],
  grouping: Grouping<T>,
  {
    unit,
    label,
    value,
    sample,
  }: {
    unit: Unit;
    label: string;
    value: (rows: T[]) => number | null;
    sample: (rows: T[]) => string;
  },
): Pick<Measure, "chart" | "detail" | "ranking" | "more"> {
  const { cells, labels } = byColumn(rows, grouping);
  const groups = [...groupBy(rows, grouping.name)].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  return {
    detail: sample([...rows]),
    chart: {
      kind: "line",
      unit,
      columns: labels,
      series: [
        { name: label, color: "var(--series-1)", values: cells.map(value) },
      ],
      reference: value([...rows]),
    },
    ranking: groups.slice(0, LISTED).map(([name, group]) => ({
      name,
      value: format(unit, value(group)),
      sample: sample(group),
    })),
    more: Math.max(0, groups.length - LISTED),
  };
}

export const counted = (n: number, one: string, many = `${one}s`) =>
  `${format("count", n)} ${n === 1 ? one : many}`;

const distinctPrs = (rows: readonly { repo: string; pr: number }[]) =>
  new Set(rows.map(prKey)).size;

export const mergeSeconds = (row: MergeRow) =>
  (row.mergedAt.getTime() - row.openedAt.getTime()) / 1000;

const fixedRate = (rows: readonly Defect[]) =>
  rows.length
    ? (rows.filter((d) => d.outcome === "fixed").length / rows.length) * 100
    : null;

const OTHER_REPOS = "Other repositories";

/** The Reviews page with the same filters. Its own period is all time. */
export const reviewsHref = (filters: Filters) =>
  `/reviews${filterQuery(filters, { period: filters.period })}`;

// Links each repository of a ranking to its rows.
const linked = <M extends Pick<Measure, "ranking">>(
  measure: M,
  filters: Filters,
  href: (filters: Filters) => string,
): M => ({
  ...measure,
  ranking: measure.ranking.map((row) => ({
    ...row,
    href: href({ ...filters, repos: [row.name] }),
  })),
});

/** The views of the panel that counts reviewed PRs and their reviews. */
export function reviewMeasures(
  filters: Filters,
  reviews: ReviewRow[],
  found: Defect[],
  colors: Map<string, string>,
): Measure[] {
  const grouping = {
    filters,
    at: (r: ReviewRow) => r.startedAt,
    name: (r: ReviewRow) => r.repo,
  };
  const perPr = groupBy(found, prKey);
  // Each PR counts in the column of each day that it has a review, with all of
  // its findings of the period.
  const findingsPerPr = (rows: readonly ReviewRow[]) =>
    [...new Set(rows.map(prKey))].map((key) => perPr.get(key)?.length ?? 0);
  const prs = distinctPrs(reviews);
  const stack = { colors, others: OTHER_REPOS };
  const lines: [string, string, Unit, (r: ReviewRow[]) => number | null][] = [
    [
      "per-pr",
      "Reviews for each PR",
      "ratio",
      (r) => (r.length ? r.length / distinctPrs(r) : null),
    ],
    [
      "findings-mean",
      "Findings for each PR, mean",
      "ratio",
      (r) => mean(findingsPerPr(r)),
    ],
    [
      "findings-median",
      "Findings for each PR, median",
      "ratio",
      (r) => median(findingsPerPr(r)),
    ],
  ];
  return [
    {
      key: "prs",
      label: "PRs reviewed",
      value: format("count", prs),
      ...linked(
        stacked(reviews, grouping, {
          unit: "count",
          total: distinctPrs,
          ...stack,
        }),
        filters,
        reviewsHref,
      ),
    },
    {
      key: "reviews",
      label: "Reviews",
      value: format("count", reviews.length),
      ...linked(
        stacked(reviews, grouping, {
          unit: "count",
          total: (r) => r.length,
          ...stack,
        }),
        filters,
        reviewsHref,
      ),
    },
    ...lines.map(([key, label, unit, value]) => ({
      key,
      label,
      value: format(unit, value(reviews)),
      ...line(reviews, grouping, {
        unit,
        label,
        value,
        sample: (r) => counted(distinctPrs(r), "PR"),
      }),
    })),
  ];
}

export const SEVERITY_LABELS = {
  high: "High",
  medium: "Medium",
  low: "Low",
} as const;

export function findingMeasures(
  filters: Filters,
  found: Defect[],
  colors: Map<string, string>,
): Measure[] {
  const views = (["high", "medium", "low"] as const)
    .map((severity) => ({
      key: severity as string,
      label: `${SEVERITY_LABELS[severity]} severity`,
      rows: found.filter((d) => d.severity === severity),
    }))
    // The agent reports no Low finding, so most periods have none.
    .filter(({ key, rows }) => key !== "low" || rows.length > 0);
  return [{ key: "all", label: "All severities", rows: found }, ...views].map(
    ({ key, label, rows }) => ({
      key,
      label,
      value: format("count", rows.length),
      ...linked(
        stacked(
          rows,
          { filters, at: (d) => d.foundAt, name: (d) => d.repo },
          {
            unit: "count",
            total: (r) => r.length,
            colors,
            others: OTHER_REPOS,
          },
        ),
        filters,
        (f) =>
          `/findings${filterQuery(f, key === "all" ? {} : { severity: key })}`,
      ),
    }),
  );
}

/**
 * The median comes first, because one PR that stays open for days moves the
 * mean of a whole month.
 */
export function mergeMeasures(
  filters: Filters,
  merges: MergeRow[],
  before: MergeRow[] | null,
): Measure[] {
  const averages = [
    ["median", "Median", median],
    ["mean", "Mean", mean],
  ] as const;
  return averages.map(([key, label, average]) => {
    const value = (rows: MergeRow[]) => average(rows.map(mergeSeconds));
    const now = value(merges);
    return {
      key,
      label,
      value: format("seconds", now),
      delta: before && change(now, value(before), "down"),
      ...line(
        merges,
        { filters, at: (m) => m.mergedAt, name: (m) => m.repo },
        {
          unit: "seconds",
          label: "Time to merge",
          value,
          sample: (r) => counted(r.length, "PR"),
        },
      ),
    };
  });
}

export function authorMeasure(filters: Filters, merges: MergeRow[]): Measure {
  const label = "Merged PRs";
  const size = (rows: MergeRow[]) => rows.length;
  const authors = groupBy(merges, (m) => m.author ?? UNKNOWN);
  return {
    key: "merged",
    label,
    value: format("count", merges.length),
    ...stacked(
      merges,
      { filters, at: (m) => m.mergedAt, name: () => label },
      {
        unit: "count",
        total: size,
        colors: new Map([[label, "var(--series-1)"]]),
        others: label,
      },
    ),
    ...ranked(
      new Map([...authors].map(([name, rows]) => [name, size(rows)])),
      "count",
    ),
  };
}

export function addressedMeasure(
  filters: Filters,
  found: Defect[],
  before: Defect[] | null,
): Measure {
  const now = fixedRate(found);
  const then = before && fixedRate(before);
  return {
    key: "addressed",
    label: "Addressed rate",
    value: format("percent", now),
    // A percentage of a percentage misleads, so a rate changes in points.
    delta:
      now === null || then === null
        ? null
        : signed(now - then, " points", "up"),
    ...linked(
      line(
        found,
        { filters, at: (d) => d.foundAt, name: (d) => d.repo },
        {
          unit: "percent",
          label: "Addressed rate",
          value: fixedRate,
          sample: (rows) =>
            `${format("count", rows.filter((d) => d.outcome === "fixed").length)} of ${counted(rows.length, "finding")}`,
        },
      ),
      filters,
      (f) => `/findings${filterQuery(f)}`,
    ),
  };
}

export const isDismissed = (d: Defect) => d.outcome === "dismissed";

export function dismissalMeasure(
  filters: Filters,
  found: Defect[],
  colors: Map<string, string>,
): Measure {
  const dismissed = found.filter(isDismissed);
  return {
    key: "dismissed",
    label: "Dismissals",
    value: format("count", dismissed.length),
    ...stacked(
      dismissed,
      { filters, at: (d) => d.foundAt, name: (d) => d.repo },
      {
        unit: "count",
        total: (r) => r.length,
        colors,
        others: OTHER_REPOS,
      },
    ),
  };
}

export interface UsageRow {
  type: "pr" | "cli";
  startedAt: Date;
  // The PR's author, or the person who ran AIR.
  developer: string | null;
  model: string;
  costUsd: number | null;
}

export const USAGE_TYPES = {
  pr: "PR reviews",
  cli: "AIR CLI reviews",
} as const;

export interface UsageTotal {
  name: string;
  reviews: number;
  // Null when no review has a price.
  costUsd: number | null;
  // The reviews whose cost is unknown. The cost leaves them out.
  unpriced: number;
  prReviews: number;
  cliReviews: number;
}

/** The cost of the reviews that have a price, or null when none has one. */
export const sumCost = (rows: readonly { costUsd: number | null }[]) =>
  rows.length > 0 && rows.every((r) => r.costUsd === null)
    ? null
    : rows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);

/** The reviews and cost of each name, highest cost first. */
export const usageTotals = (
  rows: readonly UsageRow[],
  name: (row: UsageRow) => string,
): UsageTotal[] =>
  [...groupBy(rows, name)]
    .map(([key, group]) => ({
      name: key,
      reviews: group.length,
      costUsd: sumCost(group),
      unpriced: group.filter((r) => r.costUsd === null).length,
      prReviews: group.filter((r) => r.type === "pr").length,
      cliReviews: group.filter((r) => r.type === "cli").length,
    }))
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) || a.name.localeCompare(b.name),
    );

/**
 * The average cost of a PR, or null. `rows` holds every review of each PR. It
 * leaves out a PR with a review that has no price, because the cost of that PR
 * is unknown.
 */
export function costPerPr(
  rows: readonly { repo: string; pr: number; costUsd: number | null }[],
) {
  const groups = [...groupBy(rows, (r) => `${r.repo}#${r.pr}`).values()];
  const priced = groups.filter((g) => g.every((r) => r.costUsd !== null));
  return {
    costUsd: mean(priced.map((g) => sumCost(g) ?? 0)),
    prs: priced.length,
    unpriced: groups.length - priced.length,
  };
}

export function usageMeasures(
  filters: Filters,
  rows: UsageRow[],
  modelColors: Map<string, string>,
  modelName: (id: string) => string,
): Measure[] {
  const type = (r: UsageRow) => USAGE_TYPES[r.type];
  const types = new Map([
    [USAGE_TYPES.pr, "var(--series-1)"],
    [USAGE_TYPES.cli, "var(--series-2)"],
  ] as [string, string][]);
  const model = (r: UsageRow) => modelName(r.model);
  const at = (r: UsageRow) => r.startedAt;
  const unpriced = rows.filter((r) => r.costUsd === null).length;
  const detail = unpriced
    ? `${counted(unpriced, "review")} ${unpriced === 1 ? "has" : "have"} no price`
    : undefined;
  const others = "Other models";
  return [
    {
      key: "cost",
      label: "Cost",
      value: format("usd", sumCost(rows)),
      detail,
      ...stacked(
        rows,
        { filters, at, name: type },
        { unit: "usd", total: sumCost, colors: types, others },
      ),
    },
    {
      key: "reviews",
      label: "Reviews",
      value: format("count", rows.length),
      ...stacked(
        rows,
        { filters, at, name: type },
        { unit: "count", total: (r) => r.length, colors: types, others },
      ),
    },
    {
      key: "model",
      label: "Cost by reviewer model",
      value: format("usd", sumCost(rows)),
      detail,
      ...stacked(
        rows,
        { filters, at, name: model },
        { unit: "usd", total: sumCost, colors: modelColors, others },
      ),
    },
  ];
}
