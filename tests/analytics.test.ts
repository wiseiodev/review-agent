import { describe, expect, it } from "vitest";
import {
  addressedMeasure,
  change,
  costPerPr,
  type Defect,
  defects,
  type FindingRow,
  mergeMeasures,
  palette,
  type ReviewRow,
  reviewMeasures,
  type UsageRow,
  usageMeasures,
  usageTotals,
} from "../app/_lib/analytics";
import { csv } from "../app/_lib/csv";
import {
  columns,
  type Filters,
  filterQuery,
  isoDay,
  type Params,
  parseFilters,
} from "../app/_lib/filters";

const now = new Date("2026-12-12T15:30:00Z");
const RATE_SHOP = "acme/shop";
const AGENTS = "acme/agents";

const filtersOf = (
  params: Params = {},
  { first, firstOnPr }: { first?: string; firstOnPr?: string } = {},
): Filters =>
  parseFilters(params, {
    visible: [RATE_SHOP, AGENTS],
    first: new Date(first ?? "2026-01-01T09:00:00Z"),
    firstOnPr: new Date(firstOnPr ?? first ?? "2026-01-01T09:00:00Z"),
    now,
  });

const on = (day: string) => new Date(`${day}T12:00:00Z`);

describe("parseFilters", () => {
  it("starts with the last 30 UTC days, and today is the last column", () => {
    const filters = filtersOf();
    const days = columns(filters).map(isoDay);
    expect(days).toHaveLength(30);
    expect(days[0]).toBe("2026-11-13");
    expect(days.at(-1)).toBe("2026-12-12");
  });

  it("includes the last day of custom dates, in either order", () => {
    for (const [from, to] of [
      ["2026-11-30", "2026-12-02"],
      ["2026-12-02", "2026-11-30"],
    ]) {
      const filters = filtersOf({ period: "custom", from, to });
      expect(columns(filters).map(isoDay)).toEqual([
        "2026-11-30",
        "2026-12-01",
        "2026-12-02",
      ]);
      expect(filterQuery(filters)).toBe(
        "?period=custom&from=2026-11-30&to=2026-12-02",
      );
    }
  });

  it("compares only with a period that the records cover in full", () => {
    const week = { period: "7d" };
    expect(
      filtersOf(week, { first: "2026-11-29T00:00:00Z" }).previousFrom,
    ).not.toBeNull();
    expect(
      filtersOf(week, { first: "2026-12-01T00:00:00Z" }).previousFrom,
    ).toBeNull();
    expect(filtersOf({ period: "all" }).previousFrom).toBeNull();
    // An AIR CLI review before the first PR review covers nothing for the PRs.
    expect(
      filtersOf(week, {
        first: "2026-11-01T00:00:00Z",
        firstOnPr: "2026-12-01T00:00:00Z",
      }).previousFrom,
    ).toBeNull();
  });

  it("starts each week on Monday and widens columns that do not fit", () => {
    const weeks = filtersOf({ period: "7d", by: "week" });
    expect(columns(weeks).map(isoDay)).toEqual(["2026-11-30", "2026-12-07"]);
    expect(filtersOf({ period: "all" }).grain).toBe("week");
    expect(
      filtersOf({ period: "all" }, { first: "2024-01-01T00:00:00Z" }).grain,
    ).toBe("month");
  });

  it("drops a repository that the person cannot read", () => {
    expect(filtersOf({ repo: [AGENTS, "acme/secret"] }).repos).toEqual([
      AGENTS,
    ]);
  });

  it("gives the default for a value that is not valid", () => {
    expect(
      filtersOf({ period: "custom", from: "soon", to: "", by: "toString" }),
    ).toMatchObject({ period: "30d", grain: "day" });
  });
});

const report = (
  id: string,
  firstFindingId: string,
  overrides: Partial<FindingRow> = {},
): FindingRow => ({
  id,
  reviewId: `review-of-${id}`,
  firstFindingId,
  status: "open",
  dismissed: false,
  severity: "high",
  repo: RATE_SHOP,
  pr: 1,
  author: "octocat",
  foundAt: on("2026-12-01"),
  ...overrides,
});

describe("defects", () => {
  it("gives a repeated defect one row, with the review that found it", () => {
    expect(
      defects([
        report("a", "a", { status: "superseded" }),
        report("a2", "a", { status: "fixed" }),
        report("b", "b", { status: "fixed" }),
        report("b2", "b", { dismissed: true }),
        report("c", "c", { status: "escaped" }),
        report("d", "d"),
      ]).map(({ id, reviewId, outcome }) => [id, reviewId, outcome]),
    ).toEqual([
      ["a", "review-of-a", "fixed"],
      ["b", "review-of-b", "dismissed"],
      ["c", "review-of-c", "escaped"],
      ["d", "review-of-d", "open"],
    ]);
  });
});

const defect = (overrides: Partial<Defect> = {}): Defect => ({
  id: "d",
  reviewId: "r",
  severity: "high",
  repo: RATE_SHOP,
  pr: 1,
  author: null,
  foundAt: on("2026-12-12"),
  outcome: "open",
  ...overrides,
});

describe("addressedMeasure", () => {
  it("counts only verified fixes, and leaves a day without findings empty", () => {
    const measure = addressedMeasure(
      filtersOf({ period: "7d" }),
      [
        defect({ outcome: "fixed" }),
        defect({ outcome: "dismissed" }),
        defect({ outcome: "open" }),
        defect({ outcome: "fixed", foundAt: on("2026-12-10") }),
      ],
      [
        defect({ outcome: "fixed" }),
        ...Array.from({ length: 3 }, () => defect()),
      ],
    );
    expect(measure).toMatchObject({
      value: "50%",
      detail: "2 of 4 findings",
      delta: { text: "+25 points", tone: "good" },
    });
    expect(measure.chart.series[0].values).toEqual([
      null,
      null,
      null,
      null,
      100,
      null,
      expect.closeTo(33.3, 1),
    ]);
  });
});

const review = (pr: number, day: string, repo = RATE_SHOP): ReviewRow => ({
  id: `${repo}-${pr}-${day}`,
  repo,
  pr,
  author: null,
  startedAt: on(day),
  costUsd: 1,
  reviewerModel: "openai/gpt-6.1-terra",
});

describe("reviewMeasures", () => {
  it("counts a PR once in the total and once on each day it has a review", () => {
    const rows = [
      review(1, "2026-12-11"),
      review(1, "2026-12-12"),
      review(1, "2026-12-12"),
      review(1, "2026-12-12", AGENTS),
    ];
    const colors = palette([
      [RATE_SHOP, 3],
      [AGENTS, 1],
    ]);
    const [prs, reviews, perPr] = reviewMeasures(
      filtersOf({ period: "7d" }),
      rows,
      [],
      colors,
    );
    expect([prs.value, reviews.value, perPr.value]).toEqual(["2", "4", "2.0"]);
    const last = (name: string) =>
      prs.chart.series.find((s) => s.name === name)?.values.slice(-2);
    expect(last(RATE_SHOP)).toEqual([1, 1]);
    expect(last(AGENTS)).toEqual([0, 1]);
  });

  it("adds the repositories past the fourth into one gray segment", () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const [prs] = reviewMeasures(
      filtersOf({ period: "7d" }),
      names.map((name) => review(1, "2026-12-12", name)),
      [],
      palette(names.map((name, i) => [name, 10 - i])),
    );
    expect(prs.chart.series.map((s) => s.name)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "Other repositories",
    ]);
    expect(prs.chart.series.at(-1)?.values.at(-1)).toBe(2);
  });
});

describe("mergeMeasures", () => {
  it("compares the time to merge with the period before", () => {
    const merge = (minutes: number) => ({
      repo: RATE_SHOP,
      pr: minutes,
      author: null,
      openedAt: new Date(on("2026-12-12").getTime() - minutes * 60_000),
      mergedAt: on("2026-12-12"),
    });
    const [median, mean] = mergeMeasures(
      filtersOf({ period: "7d" }),
      [merge(10), merge(20), merge(90)],
      [merge(40)],
    );
    expect(median).toMatchObject({
      value: "20m 0s",
      delta: { text: "−50%", tone: "good" },
    });
    expect(mean).toMatchObject({ value: "40m 0s", delta: { tone: "plain" } });
  });

  it("gives no change without a value to compare with", () => {
    expect(change(5, 0)).toBeNull();
    expect(change(5, null)).toBeNull();
  });
});

describe("usage", () => {
  const row = (overrides: Partial<UsageRow>): UsageRow => ({
    type: "pr",
    startedAt: on("2026-12-12"),
    developer: "octocat",
    model: "terra",
    costUsd: 1,
    ...overrides,
  });
  const rows = [
    row({}),
    row({ costUsd: null }),
    row({ costUsd: 2 }),
    row({ type: "cli", costUsd: 5 }),
  ];

  it("shows the reviews without a price apart from the cost", () => {
    expect(usageTotals(rows, (r) => r.developer ?? "")).toEqual([
      {
        name: "octocat",
        reviews: 4,
        costUsd: 8,
        unpriced: 1,
        prReviews: 3,
        cliReviews: 1,
      },
    ]);
    const [cost] = usageMeasures(filtersOf(), rows, palette([]), (id) => id);
    expect(cost).toMatchObject({
      value: "$8.00",
      detail: "1 review has no price",
    });
  });

  it("never shows an unknown cost as zero", () => {
    const unknown = [row({ costUsd: null })];
    const measures = usageMeasures(
      filtersOf(),
      unknown,
      palette([]),
      (id) => id,
    );
    for (const measure of [measures[0], measures[2]]) {
      expect(measure.value).toBe("Not priced");
      expect(measure.chart.series[0].values.at(-1)).toBeNull();
      expect(measure.chart.series[0].values.at(-2)).toBe(0);
    }
    expect(usageTotals(unknown, (r) => r.model)[0].costUsd).toBeNull();
    const free = usageMeasures(
      filtersOf(),
      [row({ costUsd: 0 })],
      palette([]),
      (id) => id,
    );
    expect(free[0].value).toBe("$0.00");
  });

  it("averages the cost of a PR over the PRs whose every review has a price", () => {
    const cost = (pr: number, costUsd: number | null) => ({
      repo: RATE_SHOP,
      pr,
      costUsd,
    });
    expect(costPerPr([cost(1, 1), cost(1, null), cost(2, 2)])).toEqual({
      costUsd: 2,
      prs: 1,
      unpriced: 1,
    });
    expect(costPerPr([cost(1, null)])).toMatchObject({ costUsd: null, prs: 0 });
  });
});

describe("csv", () => {
  it("quotes text and never starts a cell with a formula", () => {
    expect(
      csv(
        ["title", "cost"],
        [
          ['fix, "now"', -1.5],
          ['=HYPERLINK("x")', null],
          ["@user", on("2026-12-12")],
        ],
      ),
    ).toBe(
      [
        "title,cost",
        '"fix, ""now""",-1.5',
        '"\'=HYPERLINK(""x"")",',
        "'@user,2026-12-12T12:00:00.000Z",
        "",
      ].join("\r\n"),
    );
  });
});
