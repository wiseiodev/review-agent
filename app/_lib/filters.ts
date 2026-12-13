// The analytics filters, which the URL holds. All days are UTC.

export const PERIODS = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  month: "This month",
  all: "All time",
  custom: "Custom dates",
} as const;
export type Period = keyof typeof PERIODS;

export const GRAINS = { day: "Day", week: "Week", month: "Month" } as const;
export type Grain = keyof typeof GRAINS;

const DAY_MS = 24 * 60 * 60 * 1000;
// More columns than this do not fit a chart.
const MAX_COLUMNS = 92;

export interface Filters {
  period: Period;
  grain: Grain;
  from: Date;
  // The end is exclusive.
  to: Date;
  // The start of the period of the same length before `from`, or null when the
  // records do not cover it, so a comparison never reads a partial period.
  previousFrom: Date | null;
  // Empty means every repository that the person can read, or every author.
  repos: string[];
  authors: string[];
}

export type Params = Record<string, string | string[] | undefined>;

const list = (value: string | string[] | undefined) =>
  value === undefined ? [] : [value].flat();

const startOfDay = (date: Date) =>
  new Date(Math.floor(date.getTime() / DAY_MS) * DAY_MS);

const day = (value: string | string[] | undefined) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
};

export const isoDay = (date: Date) => date.toISOString().slice(0, 10);

const isKey = <T extends object>(map: T, key: unknown): key is keyof T =>
  typeof key === "string" && Object.hasOwn(map, key);

/** The first day of the day, week (from Monday), or month that holds `date`. */
export function startOf(grain: Grain, date: Date): Date {
  const start = startOfDay(date);
  if (grain === "week") {
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  }
  if (grain === "month") start.setUTCDate(1);
  return start;
}

function next(grain: Grain, start: Date): Date {
  const end = new Date(start);
  if (grain === "month") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (grain === "week" ? 7 : 1));
  return end;
}

/** The first day of each column of a chart, in order. */
export function columns({ grain, from, to }: Filters): Date[] {
  const starts: Date[] = [];
  for (let at = startOf(grain, from); at < to; at = next(grain, at)) {
    starts.push(at);
  }
  return starts;
}

/**
 * The filters that the URL gives. All time starts at `first`, the time of the
 * first record. A comparison needs PR reviews over the whole earlier period, so
 * it depends on `firstOnPr`, the time of the first PR review. A value that is
 * not valid gets the default, and a repository that the person cannot read is
 * dropped.
 */
export function parseFilters(
  params: Params,
  {
    visible,
    first,
    firstOnPr,
    now,
  }: {
    visible: string[];
    first: Date | null;
    firstOnPr: Date | null;
    now: Date;
  },
): Filters {
  const today = startOfDay(now);
  const back = (days: number) => new Date(today.getTime() - days * DAY_MS);
  const customFrom = day(params.from);
  const customTo = day(params.to);
  const custom =
    params.period === "custom" && customFrom && customTo
      ? customFrom <= customTo
        ? [customFrom, customTo]
        : [customTo, customFrom]
      : null;
  const period: Period = custom
    ? "custom"
    : isKey(PERIODS, params.period) && params.period !== "custom"
      ? params.period
      : "30d";
  const from = {
    "7d": () => back(6),
    "30d": () => back(29),
    "90d": () => back(89),
    month: () => startOf("month", now),
    all: () => startOfDay(first ?? back(29)),
    custom: () => custom?.[0] ?? back(29),
  }[period]();
  const to = custom ? new Date(custom[1].getTime() + DAY_MS) : now;
  const days = (to.getTime() - from.getTime()) / DAY_MS;
  const fits = { day: days <= MAX_COLUMNS, week: days <= MAX_COLUMNS * 7 };
  const asked = isKey(GRAINS, params.by) ? params.by : "day";
  const grain =
    asked === "day" && fits.day
      ? "day"
      : asked !== "month" && fits.week
        ? "week"
        : "month";
  const previous = new Date(2 * from.getTime() - to.getTime());
  return {
    period,
    grain,
    from,
    to,
    previousFrom:
      firstOnPr && period !== "all" && previous >= startOfDay(firstOnPr)
        ? previous
        : null,
    repos: list(params.repo).filter((repo) => visible.includes(repo)),
    authors: list(params.author),
  };
}

/** The query string that gives the same filters on another page. */
export function filterQuery(
  filters: Filters,
  more: Record<string, string> = {},
) {
  const query = new URLSearchParams(more);
  if (filters.period !== "30d") query.set("period", filters.period);
  if (filters.period === "custom") {
    query.set("from", isoDay(filters.from));
    query.set("to", isoDay(new Date(filters.to.getTime() - DAY_MS)));
  }
  if (filters.grain !== "day") query.set("by", filters.grain);
  for (const repo of filters.repos) query.append("repo", repo);
  for (const author of filters.authors) query.append("author", author);
  return query.size > 0 ? `?${query}` : "";
}
