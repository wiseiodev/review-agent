import type { Metadata } from "next";
import Link from "next/link";
import { CLAUDE, MODEL_NAMES, TERRA } from "../../../agent/lib/models";
import { AnalyticsHead, Totals } from "../../_components/analytics-head";
import { ChartPanel } from "../../_components/chart-panel";
import type { SearchParams } from "../../_components/notice";
import {
  costPerPr,
  counted,
  reviewsHref,
  sumCost,
  UNKNOWN,
  USAGE_TYPES,
  type UsageTotal,
  usageMeasures,
  usageTotals,
} from "../../_lib/analytics";
import {
  analyticsScope,
  loadPrCosts,
  loadUsage,
} from "../../_lib/analytics-data";
import { format } from "../../_lib/chart";
import { modelName, usd } from "../../_lib/format";

export const metadata: Metadata = { title: "Usage" };

// The two models that run most reviews come first, so each keeps its color.
const MODEL_COLORS = new Map(
  [...new Set([TERRA, CLAUDE, ...Object.keys(MODEL_NAMES)])].map(
    (id, i): [string, string] => [
      modelName(id),
      i < 4 ? `var(--series-${i + 1})` : "var(--series-other)",
    ],
  ),
);

function UsageTable({
  id,
  title,
  heading,
  rows,
  prHref,
}: {
  id: string;
  title: string;
  heading: string;
  rows: UsageTotal[];
  // Splits the count into PR reviews, which this links, and AIR CLI reviews.
  prHref?: (name: string) => string | null;
}) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">{heading}</th>
              {prHref && (
                <>
                  <th scope="col" className="number">
                    {USAGE_TYPES.pr}
                  </th>
                  <th scope="col" className="number">
                    {USAGE_TYPES.cli}
                  </th>
                </>
              )}
              <th scope="col" className="number">
                {prHref ? "All reviews" : "Reviews"}
              </th>
              <th scope="col" className="number">
                Cost
              </th>
              <th scope="col" className="number">
                Cost for each review
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const priced = row.reviews - row.unpriced;
              const href = prHref?.(row.name);
              const prReviews = format("count", row.prReviews);
              return (
                <tr key={row.name}>
                  <th scope="row">{row.name}</th>
                  {prHref && (
                    <>
                      <td className="number">
                        {href ? (
                          <Link href={href}>{prReviews}</Link>
                        ) : (
                          prReviews
                        )}
                      </td>
                      <td className="number">
                        {format("count", row.cliReviews)}
                      </td>
                    </>
                  )}
                  <td className="number">{format("count", row.reviews)}</td>
                  <td className="number">
                    {usd(row.costUsd)}
                    {row.unpriced > 0 && priced > 0 && (
                      <span className="cell-note">
                        {row.unpriced} not priced
                      </span>
                    )}
                  </td>
                  <td className="number">
                    {row.costUsd === null ? "—" : usd(row.costUsd / priced)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default async function UsageDashboard({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const scope = await analyticsScope(await searchParams);
  const [rows, prCosts] = await Promise.all([
    loadUsage(scope),
    loadPrCosts(scope),
  ]);
  const name = (id: string) => modelName(id || null);
  const prReviews = rows.filter((r) => r.type === "pr");
  const unpriced = rows.filter((r) => r.costUsd === null).length;
  const perPr = costPerPr(prCosts);

  return (
    <>
      <AnalyticsHead scope={scope} current="/usage" />
      <Totals
        totals={[
          {
            label: "Cost",
            value: usd(sumCost(rows)),
            detail:
              unpriced > 0
                ? `Leaves out ${counted(unpriced, "review")} with no price`
                : "Each review has a price",
          },
          {
            label: "Reviews",
            value: format("count", rows.length),
            detail: (
              <>
                <Link href={reviewsHref(scope.filters)}>
                  {format("count", prReviews.length)} on PRs
                </Link>
                , {format("count", rows.length - prReviews.length)} from AIR CLI
              </>
            ),
          },
          {
            label: "Cost for each PR",
            value: prCosts.length > 0 ? usd(perPr.costUsd) : "—",
            detail:
              [
                ...(perPr.prs > 0
                  ? [
                      `Every review of ${counted(perPr.prs, "PR")}, also outside this period`,
                    ]
                  : []),
                ...(perPr.unpriced > 0
                  ? [
                      `Leaves out ${counted(perPr.unpriced, "PR")} with a review that has no price`,
                    ]
                  : []),
              ].join(". ") || "No PR review in this period",
          },
        ]}
      />
      <div className="panels">
        <ChartPanel
          wide
          title="Cost and reviews"
          note="Includes failed and cancelled reviews, because they cost money too. Leaves out thread replies, lesson drafts, and evals, which the review records do not hold."
          measures={usageMeasures(scope.filters, rows, MODEL_COLORS, name)}
          empty="No review started in this period."
        />
      </div>
      {rows.length > 0 && (
        <>
          <div className="pair">
            <UsageTable
              id="types"
              title="By type of review"
              heading="Type"
              rows={usageTotals(rows, (r) => USAGE_TYPES[r.type])}
            />
            <UsageTable
              id="models"
              title="By reviewer model"
              heading="Reviewer model"
              rows={usageTotals(rows, (r) => name(r.model))}
            />
          </div>
          <UsageTable
            id="developers"
            title="By developer"
            heading="Developer"
            rows={usageTotals(rows, (r) => r.developer ?? UNKNOWN)}
            prHref={(author) =>
              author === UNKNOWN
                ? null
                : reviewsHref({ ...scope.filters, authors: [author] })
            }
          />
        </>
      )}
    </>
  );
}
