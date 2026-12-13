import type { NextRequest } from "next/server";
import { REVIEW_STAGES } from "../../../agent/lib/db/schema";
import { USAGE_TYPES } from "../../_lib/analytics";
import {
  analyticsScope,
  defectText,
  loadPerformance,
  loadReviews,
  loadUsage,
  type Scope,
  selectDefects,
  split,
} from "../../_lib/analytics-data";
import { type Cell, csv } from "../../_lib/csv";
import { isoDay, type Params } from "../../_lib/filters";
import { modelName, secondsBetween } from "../../_lib/format";
import { reviewResults } from "../../_lib/overview";

type Table = { header: string[]; rows: Cell[][] };

async function reviewTable(scope: Scope): Promise<Table> {
  const { now } = split(scope, await loadReviews(scope), (r) => r.startedAt);
  return {
    header: [
      "Started",
      "Repository",
      "PR",
      "Title",
      "Author",
      "Author agent",
      "Head",
      "Result",
      "Score",
      "Reviewer model",
      "Seconds",
      "Cost (USD)",
      "Merged",
    ],
    rows: now.map((r) => [
      r.startedAt,
      r.repo,
      r.pr,
      r.title,
      r.author,
      r.authorAgent,
      r.headSha,
      r.status,
      r.score,
      modelName(r.reviewerModel),
      secondsBetween(r.startedAt, r.finishedAt),
      r.costUsd,
      r.mergedAt,
    ]),
  };
}

async function findingTable(scope: Scope, params: Params): Promise<Table> {
  const { selected } = await selectDefects(scope, params);
  const text = await defectText(selected.map((d) => d.id));
  return {
    header: [
      "Found",
      "Repository",
      "PR",
      "Title",
      "Author",
      "Reference",
      "Severity",
      "Outcome",
      "Finding",
      "File",
      "Line",
    ],
    rows: selected.map((d) => {
      const report = text.get(d.id);
      return [
        d.foundAt,
        d.repo,
        d.pr,
        report?.title ?? null,
        d.author,
        report?.ref ? `F${report.ref}` : null,
        d.severity,
        d.outcome,
        report?.claim ?? null,
        report?.file ?? null,
        report?.line ?? null,
      ];
    }),
  };
}

async function usageTable(scope: Scope): Promise<Table> {
  return {
    header: [
      "Started",
      "Type",
      "Repository",
      "PR",
      "Developer",
      "Result",
      "Reviewer model",
      "Cost (USD)",
    ],
    rows: (await loadUsage(scope)).map((r) => [
      r.startedAt,
      USAGE_TYPES[r.type],
      r.repo,
      r.pr,
      r.developer,
      r.status,
      modelName(r.model || null),
      r.costUsd,
    ]),
  };
}

async function performanceTable(scope: Scope): Promise<Table> {
  const { reviews, findings } = await loadPerformance(scope);
  return {
    header: [
      "Started",
      "Repository",
      "PR",
      "Head",
      "Result",
      "Reviewer model",
      "Author agent",
      "Cost (USD)",
      "Seconds",
      "Defects",
      "Fixed",
      "Dismissed",
      "Escaped",
      ...REVIEW_STAGES.map(
        (stage) => `${stage[0].toUpperCase()}${stage.slice(1)} seconds`,
      ),
    ],
    rows: reviewResults(reviews, findings).map(
      ({ review: r, summary, stages }) => [
        r.startedAt,
        r.repo,
        r.pr,
        r.headSha,
        r.status,
        modelName(r.reviewerModel),
        r.authorAgent,
        r.costUsd,
        secondsBetween(r.startedAt, r.finishedAt),
        summary?.defects ?? 0,
        summary?.fixed ?? 0,
        summary?.dismissed ?? 0,
        summary?.escaped ?? 0,
        ...REVIEW_STAGES.map((stage) => stages.get(stage) ?? null),
      ],
    ),
  };
}

const TABLES = {
  reviews: reviewTable,
  findings: findingTable,
  usage: usageTable,
  performance: performanceTable,
};

/** The rows behind an analytics tab as CSV, with the filters of its URL. */
export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  const params: Params = Object.fromEntries(
    [...new Set(query.keys())].map((key) => {
      const values = query.getAll(key);
      return [key, values.length > 1 ? values : values[0]];
    }),
  );
  const scope = await analyticsScope(params);
  const name =
    typeof params.rows === "string" && Object.hasOwn(TABLES, params.rows)
      ? (params.rows as keyof typeof TABLES)
      : "reviews";
  const table = await TABLES[name](scope, params);
  const last = new Date(scope.filters.to.getTime() - 1);
  return new Response(csv(table.header, table.rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}-${isoDay(scope.filters.from)}-to-${isoDay(last)}.csv"`,
      "cache-control": "private, no-store",
    },
  });
}
