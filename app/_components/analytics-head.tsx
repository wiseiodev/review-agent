import Link from "next/link";
import type { ReactNode } from "react";
import type { Scope } from "../_lib/analytics-data";
import { filterQuery, isoDay } from "../_lib/filters";
import { Filters } from "./filters";

export const TABS = [
  { href: "/", label: "PR reviews", rows: "reviews", charts: true },
  { href: "/findings", label: "Findings", rows: "findings", charts: false },
  { href: "/usage", label: "Usage", rows: "usage", charts: true },
  {
    href: "/performance",
    label: "Performance",
    rows: "performance",
    charts: false,
  },
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The filters of a page. `charts` adds the width of the chart columns. */
export function ScopeFilters({
  scope: { filters, visible, authors },
  charts = false,
}: {
  scope: Scope;
  charts?: boolean;
}) {
  return (
    <Filters
      period={filters.period}
      grain={charts ? filters.grain : null}
      from={isoDay(filters.from)}
      to={isoDay(new Date(filters.to.getTime() - 1))}
      repos={visible}
      authors={authors}
      selectedRepos={filters.repos}
      selectedAuthors={filters.authors}
    />
  );
}

/** The title, tabs, filters, and export of each analytics page. */
export function AnalyticsHead({
  scope,
  current,
  exportQuery = {},
}: {
  scope: Scope;
  current: (typeof TABS)[number]["href"];
  // The page's own filters, so its export has the rows that it shows.
  exportQuery?: Record<string, string>;
}) {
  const { filters, unread } = scope;
  const tab = TABS.find(({ href }) => href === current) ?? TABS[0];
  return (
    <div className="analytics-head">
      <div className="section-head">
        <h1>Analytics</h1>
        <a
          className="button quiet"
          href={`/export${filterQuery(filters, { ...exportQuery, rows: tab.rows })}`}
          download
        >
          Export CSV
        </a>
      </div>
      <div className="analytics-bar">
        <nav aria-label="Analytics" className="tabs analytics-tabs">
          {TABS.map(({ href, label }) => (
            <Link
              key={href}
              href={`${href}${filterQuery(filters)}`}
              aria-current={href === current ? "page" : undefined}
            >
              {label}
            </Link>
          ))}
        </nav>
        <ScopeFilters scope={scope} charts={tab.charts} />
      </div>
      {unread > 0 && (
        <p role="status" className="notice amber">
          GitHub did not give the current details of {unread}{" "}
          {unread === 1 ? "pull request" : "pull requests"}. Their author,
          title, or merge time can be missing or old here. Reload the page to
          try again.
        </p>
      )}
    </div>
  );
}

export interface Total {
  label: string;
  value: string;
  // The page with the rows behind the value.
  href?: string;
  detail?: ReactNode;
}

/** The totals of the period, in one strip. */
export function Totals({ totals }: { totals: Total[] }) {
  return (
    <dl className="totals">
      {totals.map(({ label, value, href, detail }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <strong>
              {href ? (
                <Link href={href} className="rows-link large">
                  {value}
                </Link>
              ) : (
                value
              )}
            </strong>
            {detail && <span>{detail}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export const previousLabel = ({ filters }: Scope) =>
  `the ${Math.round((filters.to.getTime() - filters.from.getTime()) / DAY_MS)} days before`;
