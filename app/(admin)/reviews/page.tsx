import { desc, eq, sql } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { getDb } from "../../../agent/lib/db/client";
import { findings, pullRequests, reviews } from "../../../agent/lib/db/schema";
import { ScopeFilters } from "../../_components/analytics-head";
import { one, type SearchParams } from "../../_components/notice";
import { StatusBadge } from "../../_components/status";
import {
  analyticsScope,
  onPull,
  selectedReviews,
} from "../../_lib/analytics-data";
import { filterQuery } from "../../_lib/filters";
import {
  duration,
  modelName,
  secondsBetween,
  shortSha,
  usd,
  utc,
} from "../../_lib/format";

export const metadata: Metadata = { title: "Reviews" };

const PAGE_SIZE = 50;

export default async function ReviewsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const scope = await analyticsScope({ period: "all", ...params });
  const page = Math.max(1, Math.trunc(Number(one(params.page))) || 1);
  const pageHref = (to: number) =>
    `/reviews${filterQuery(scope.filters, {
      period: scope.filters.period,
      ...(to > 1 && { page: String(to) }),
    })}`;
  const rows = await getDb()
    .select({
      id: reviews.id,
      repo: reviews.repo,
      pr: reviews.pr,
      headSha: reviews.headSha,
      status: reviews.status,
      reviewerModel: reviews.reviewerModel,
      authorAgent: reviews.authorAgent,
      startedAt: reviews.startedAt,
      finishedAt: reviews.finishedAt,
      costUsd: reviews.costUsd,
      findings: sql<number>`count(${findings.id})::int`,
    })
    .from(reviews)
    .leftJoin(findings, eq(findings.reviewId, reviews.id))
    .leftJoin(pullRequests, onPull(reviews.repo, reviews.pr))
    .where(selectedReviews(scope))
    .groupBy(reviews.id)
    .orderBy(desc(reviews.startedAt))
    .limit(PAGE_SIZE + 1)
    .offset((page - 1) * PAGE_SIZE);
  const more = rows.length > PAGE_SIZE;

  return (
    <>
      <div className="page-head">
        <h1>Reviews</h1>
        <p className="muted">Newest first. Times are UTC.</p>
      </div>
      <ScopeFilters scope={scope} />
      {rows.length === 0 ? (
        <p className="empty">
          {page === 1
            ? "No reviews match these filters. A review appears here after the agent checks out a PR."
            : "No older reviews."}
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Pull request</th>
                <th scope="col">Head</th>
                <th scope="col">Result</th>
                <th scope="col">Reviewer</th>
                <th scope="col">Author agent</th>
                <th scope="col" className="number">
                  Findings
                </th>
                <th scope="col" className="number">
                  Cost
                </th>
                <th scope="col" className="number">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, PAGE_SIZE).map((r) => (
                <tr key={r.id}>
                  <td className="nowrap">{utc(r.startedAt)}</td>
                  <td className="nowrap">
                    <Link href={`/reviews/${r.id}`}>
                      {r.repo} #{r.pr}
                    </Link>
                  </td>
                  <td className="mono">{shortSha(r.headSha)}</td>
                  <td>
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="nowrap">{modelName(r.reviewerModel)}</td>
                  <td>{r.authorAgent ?? "Unknown"}</td>
                  <td className="number">{r.findings}</td>
                  <td className="number">{usd(r.costUsd)}</td>
                  <td className="number">
                    {duration(secondsBetween(r.startedAt, r.finishedAt))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(page > 1 || more) && (
        <nav aria-label="Pages" className="pager">
          {page > 1 && (
            <Link href={pageHref(page - 1)} className="button quiet">
              Newer reviews
            </Link>
          )}
          {more && (
            <Link href={pageHref(page + 1)} className="button quiet">
              Older reviews
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
