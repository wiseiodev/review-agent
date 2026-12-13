import type { Metadata } from "next";
import Link from "next/link";
import { AnalyticsHead, Totals } from "../../_components/analytics-head";
import { FilterSearch, FilterSelect } from "../../_components/filters";
import { one, type SearchParams } from "../../_components/notice";
import { SeverityBadge, StatusBadge } from "../../_components/status";
import { SEVERITY_LABELS } from "../../_lib/analytics";
import {
  analyticsScope,
  defectText,
  SORTS,
  selectDefects,
} from "../../_lib/analytics-data";
import { format } from "../../_lib/chart";
import { filterQuery } from "../../_lib/filters";
import { day } from "../../_lib/format";
import type { Outcome } from "../../_lib/overview";

export const metadata: Metadata = { title: "Findings" };

const SIZES = { "10": "10 rows", "25": "25 rows", "50": "50 rows" } as const;

const OUTCOMES: Record<Outcome, string> = {
  open: "Open",
  fixed: "Fixed",
  dismissed: "Dismissed",
  escaped: "Escaped",
};

export default async function FindingsDashboard({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const scope = await analyticsScope(params);
  const { all, selected, sort } = await selectDefects(scope, params);
  const size = Object.hasOwn(SIZES, one(params.size) ?? "")
    ? Number(one(params.size))
    : 10;
  const pages = Math.max(1, Math.ceil(selected.length / size));
  const page = Math.min(
    pages,
    Math.max(1, Math.trunc(Number(one(params.page))) || 1),
  );
  const start = (page - 1) * size;
  const rows = selected.slice(start, start + size);
  const text = await defectText(rows.map((d) => d.id));

  const own = Object.fromEntries(
    ["q", "severity", "outcome", "sort"].flatMap((key) => {
      const value = one(params[key]);
      return value ? [[key, value]] : [];
    }),
  );
  const pageHref = (to: number) =>
    `/findings${filterQuery(scope.filters, {
      ...own,
      ...(size !== 10 && { size: String(size) }),
      ...(to > 1 && { page: String(to) }),
    })}`;
  const total = (outcome: Outcome, meaning: string) => {
    const n = all.filter((d) => d.outcome === outcome).length;
    return {
      label: OUTCOMES[outcome],
      value: format("count", n),
      href: `/findings${filterQuery(scope.filters, { outcome })}`,
      detail: all.length
        ? `${format("percent", (n / all.length) * 100)}, ${meaning}`
        : meaning,
    };
  };
  const severities = Object.entries(SEVERITY_LABELS).flatMap(([key, label]) => {
    const n = all.filter((d) => d.severity === key).length;
    return n > 0 ? [`${format("count", n)} ${label}`] : [];
  });

  return (
    <>
      <AnalyticsHead scope={scope} current="/findings" exportQuery={own} />
      <Totals
        totals={[
          {
            label: "All findings",
            value: format("count", all.length),
            href: `/findings${filterQuery(scope.filters)}`,
            detail: severities.join(", "),
          },
          total("open", "no fix verified"),
          total("fixed", "verified by a later review"),
          total(
            "dismissed",
            "closed by a person. Not always a false positive.",
          ),
          total(
            "escaped",
            "changed by a later fix PR. The daily job checks each enrolled repository, and can miss some.",
          ),
        ]}
      />
      <section aria-labelledby="rows">
        <h2 id="rows">Each finding</h2>
        <p className="muted lede">
          A defect that several reviews report has one row, with its first
          report. The period selects findings by the day that a review first
          found them.
        </p>
        <search className="filters" aria-label="Findings">
          <FilterSearch
            name="q"
            value={one(params.q) ?? ""}
            label="Search text, repository, PR, author, or file"
          />
          <FilterSelect
            label="Severity"
            name="severity"
            value={one(params.severity) ?? ""}
            fallback=""
            options={{ "": "All severities", ...SEVERITY_LABELS }}
          />
          <FilterSelect
            label="Outcome"
            name="outcome"
            value={one(params.outcome) ?? ""}
            fallback=""
            options={{ "": "All outcomes", ...OUTCOMES }}
          />
          <FilterSelect
            label="Order"
            name="sort"
            value={sort}
            fallback="newest"
            options={SORTS}
          />
        </search>
        {rows.length === 0 ? (
          <p className="empty">
            {all.length === 0
              ? "No review found a defect in this period. Choose a longer period or more repositories."
              : "No finding matches this search. Change the text, the severity, or the outcome."}
          </p>
        ) : (
          <div className="table-wrap">
            <table className="finding-rows">
              <thead>
                <tr>
                  <th scope="col">Finding</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Pull request</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Found</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => {
                  const report = text.get(d.id);
                  const pull = `https://github.com/${d.repo}/pull/${d.pr}`;
                  return (
                    <tr key={d.id}>
                      <td>
                        <Link href={`/reviews/${d.reviewId}`}>
                          {report?.claim}
                        </Link>
                        <span className="cell-note wrap">
                          {report?.file}
                          {report?.line ? `:${report.line}` : ""}
                        </span>
                      </td>
                      <td>
                        <SeverityBadge severity={d.severity} />
                      </td>
                      <td className="finding-pr">
                        <a
                          href={
                            report?.commentId
                              ? `${pull}#discussion_r${report.commentId}`
                              : pull
                          }
                        >
                          {d.repo} #{d.pr}
                        </a>
                        <span className="cell-note">{report?.title}</span>
                      </td>
                      <td>
                        <StatusBadge status={d.outcome} />
                      </td>
                      <td className="nowrap">{day(d.foundAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {selected.length > 0 && (
          <nav aria-label="Pages of findings" className="pager">
            <span className="muted">
              {start + 1} to {start + rows.length} of{" "}
              {format("count", selected.length)}
            </span>
            {page > 1 && (
              <Link
                href={pageHref(page - 1)}
                className="button quiet"
                scroll={false}
              >
                Previous
              </Link>
            )}
            {page < pages && (
              <Link
                href={pageHref(page + 1)}
                className="button quiet"
                scroll={false}
              >
                Next
              </Link>
            )}
            <FilterSelect
              label="Rows on each page"
              name="size"
              value={String(size)}
              fallback="10"
              options={SIZES}
            />
          </nav>
        )}
      </section>
    </>
  );
}
