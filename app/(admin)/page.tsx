import type { Metadata } from "next";
import Link from "next/link";
import {
  AnalyticsHead,
  previousLabel,
  Totals,
} from "../_components/analytics-head";
import { ChartPanel } from "../_components/chart-panel";
import type { SearchParams } from "../_components/notice";
import {
  addressedMeasure,
  authorMeasure,
  change,
  defects,
  dismissalMeasure,
  findingMeasures,
  isDismissed,
  mean,
  mergeMeasures,
  mergeSeconds,
  prKey,
  reviewMeasures,
  reviewsHref,
} from "../_lib/analytics";
import {
  analyticsScope,
  latestDismissals,
  loadFindings,
  loadMerges,
  loadReviews,
  repoColors,
  split,
} from "../_lib/analytics-data";
import { type Delta, format } from "../_lib/chart";
import { filterQuery } from "../_lib/filters";
import { median } from "../_lib/overview";

export const metadata: Metadata = { title: "Analytics" };

const LATEST = 3;

function Change({ delta, than }: { delta: Delta | null; than: string }) {
  if (!delta) return null;
  return (
    <>
      <b className={`delta ${delta.tone}`}>{delta.text}</b> from {than}
    </>
  );
}

export default async function ReviewsDashboard({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const scope = await analyticsScope(await searchParams);
  const { filters } = scope;
  const [loadedReviews, loadedFindings, loadedMerges, colors] =
    await Promise.all([
      loadReviews(scope),
      loadFindings(scope),
      loadMerges(scope),
      repoColors(scope),
    ]);
  const reviews = split(scope, loadedReviews, (r) => r.startedAt);
  const found = split(scope, defects(loadedFindings), (d) => d.foundAt);
  const merges = split(scope, loadedMerges, (m) => m.mergedAt);
  const reasons = await latestDismissals(
    found.now.filter(isDismissed).map((d) => d.id),
    LATEST,
  );
  const prs = (rows: { repo: string; pr: number }[]) =>
    new Set(rows.map(prKey)).size;
  const mergeTime = mean(merges.now.map(mergeSeconds));
  const than = previousLabel(scope);
  const repos = new Set(found.now.map((d) => d.repo)).size;

  return (
    <>
      <AnalyticsHead scope={scope} current="/" />
      <Totals
        totals={[
          {
            label: "Pull requests reviewed",
            value: format("count", prs(reviews.now)),
            href: reviewsHref(filters),
            detail: (
              <Change
                delta={
                  reviews.before &&
                  change(prs(reviews.now), prs(reviews.before))
                }
                than={than}
              />
            ),
          },
          {
            label: "Reviews",
            value: format("count", reviews.now.length),
            href: reviewsHref(filters),
            detail: (
              <Change
                delta={
                  reviews.before &&
                  change(reviews.now.length, reviews.before.length)
                }
                than={than}
              />
            ),
          },
          {
            label: "Average time to merge",
            value: format("seconds", mergeTime),
            detail: (
              <>
                {merges.before && (
                  <Change
                    delta={change(
                      mergeTime,
                      mean(merges.before.map(mergeSeconds)),
                      "down",
                    )}
                    than={than}
                  />
                )}
                <span className="block">
                  Median{" "}
                  {format("seconds", median(merges.now.map(mergeSeconds)))}
                </span>
              </>
            ),
          },
          {
            label: "Findings",
            value: format("count", found.now.length),
            href: `/findings${filterQuery(filters)}`,
            detail:
              repos > 0 &&
              `In ${repos} ${repos === 1 ? "repository" : "repositories"}`,
          },
        ]}
      />
      <div className="panels">
        <ChartPanel
          title="PRs reviewed"
          note="A PR counts in each column where it has a review, and once in the total."
          measures={reviewMeasures(filters, reviews.now, found.now, colors)}
          rankingTitle="Top repositories"
          empty="No review started in this period."
        />
        <ChartPanel
          title="Findings"
          note="Each defect counts once, when a review first found it."
          measures={findingMeasures(filters, found.now, colors)}
          rankingTitle="Repositories with the most findings"
          empty="No review found a defect in this period."
        />
        <ChartPanel
          title="Time to merge"
          note="From open to merge, for each reviewed PR, on the day it merged."
          measures={mergeMeasures(filters, merges.now, merges.before)}
          rankingTitle="Repositories with the most merged PRs"
          empty="No reviewed PR merged in this period."
        />
        <ChartPanel
          title="Merged PRs by author"
          note="Reviewed PRs, by the GitHub account that opened them."
          measures={[authorMeasure(filters, merges.now)]}
          rankingTitle="Top authors"
          empty="No reviewed PR merged in this period."
        />
        <ChartPanel
          title="Addressed rate"
          note="The share of findings that a later review verified as fixed. A fix that no review checked does not count."
          measures={[addressedMeasure(filters, found.now, found.before)]}
          rankingTitle="Repositories with the most findings"
          empty="No review found a defect in this period."
        />
        <ChartPanel
          title="Dismissals"
          note="Findings that a person closed with a reason, on the day a review found them. An accepted limit is a dismissal too, so this does not count false positives."
          measures={[dismissalMeasure(filters, found.now, colors)]}
          rankingTitle="Latest reasons"
          empty="Nobody dismissed a finding of this period."
        >
          {reasons.length > 0 ? (
            <ul className="reasons-list">
              {reasons.map((d) => (
                <li key={d.id}>
                  <Link href={`/reviews/${d.reviewId}`}>{d.claim}</Link>
                  <p>{d.reason}</p>
                </li>
              ))}
              <li>
                <Link
                  href={`/findings${filterQuery(filters, { outcome: "dismissed" })}`}
                >
                  See the dismissed findings
                </Link>
              </li>
            </ul>
          ) : (
            <p className="muted">No reasons in this period.</p>
          )}
        </ChartPanel>
      </div>
    </>
  );
}
