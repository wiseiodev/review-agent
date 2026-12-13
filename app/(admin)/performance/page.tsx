import type { Metadata } from "next";
import Link from "next/link";
import { AnalyticsHead } from "../../_components/analytics-head";
import type { SearchParams } from "../../_components/notice";
import { analyticsScope, loadPerformance } from "../../_lib/analytics-data";
import { format } from "../../_lib/chart";
import {
  duration,
  modelName,
  shortSha,
  statusLabel,
  usd,
  utc,
} from "../../_lib/format";
import {
  type StageTimes,
  type Summary,
  stageTimes,
  summarize,
} from "../../_lib/overview";

export const metadata: Metadata = { title: "Performance" };

function SummaryTable({
  caption,
  heading,
  rows,
  total,
}: {
  caption: string;
  heading: string;
  rows: Summary[];
  total: Summary;
}) {
  const cells = (row: Summary) => (
    <>
      <td className="number">{format("count", row.reviews)}</td>
      <td className="number">
        {usd(row.unpriced === row.reviews ? null : row.costUsd)}
        {row.unpriced > 0 && row.unpriced < row.reviews && (
          <span className="cell-note">
            {format("count", row.unpriced)} not priced
          </span>
        )}
      </td>
      <td className="number">{duration(row.medianSeconds)}</td>
      <td className="number">{format("count", row.defects)}</td>
      <td className="number">{format("count", row.fixed)}</td>
      <td className="number">{format("count", row.dismissed)}</td>
      <td className="number">{format("count", row.escaped)}</td>
    </>
  );
  return (
    <div className="table-wrap">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{heading}</th>
            <th scope="col" className="number">
              Reviews
            </th>
            <th scope="col" className="number">
              Cost
            </th>
            <th scope="col" className="number">
              Median time
            </th>
            <th scope="col" className="number">
              Defects
            </th>
            <th scope="col" className="number">
              Fixed
            </th>
            <th scope="col" className="number">
              Dismissed
            </th>
            <th scope="col" className="number">
              Escaped
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.key}</th>
              {cells(row)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">All reviews</th>
            {cells(total)}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

const STAGE_LABELS = {
  queued: { name: "Queue", note: "Review accepted until the reviewer starts" },
  preparing: { name: "Preparing", note: "Reviewer start until checkout" },
  reviewing: {
    name: "Reviewing",
    note: "Checkout until the checks start or the result",
  },
  verifying: { name: "Verifying", note: "Checks start until the result" },
  publishing: { name: "Publishing", note: "Result until the review ends" },
} as const;

function StageDurations({ times }: { times: StageTimes }) {
  const longest = Math.max(...times.stages.map((s) => s.medianSeconds ?? 0));
  const row = ({
    stage,
    reviews,
    medianSeconds,
  }: StageTimes["stages"][number]) => (
    <tr key={stage}>
      <th scope="row">
        {STAGE_LABELS[stage].name}
        <span className="cell-note">{STAGE_LABELS[stage].note}</span>
      </th>
      <td className="stage-track">
        {medianSeconds !== null && longest > 0 && (
          <span
            aria-hidden="true"
            className="stage-bar"
            style={{ width: `${(medianSeconds / longest) * 100}%` }}
            title={`${STAGE_LABELS[stage].name}: ${duration(medianSeconds)}`}
          />
        )}
      </td>
      <td className="number">{duration(medianSeconds)}</td>
      <td className="number">{format("count", reviews)}</td>
    </tr>
  );
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">Median, on one scale</th>
            <th scope="col" className="number">
              Median time
            </th>
            <th scope="col" className="number">
              Reviews
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="rowgroup" colSpan={4} className="stage-group">
              Waiting
            </th>
          </tr>
          {times.stages.slice(0, 1).map(row)}
        </tbody>
        <tbody>
          <tr>
            <th scope="rowgroup" colSpan={4} className="stage-group">
              Running
            </th>
          </tr>
          {times.stages.slice(1).map(row)}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Reviewer start to finish</th>
            <td />
            <td className="number">{duration(times.runningMedianSeconds)}</td>
            <td className="number">{times.recorded}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export default async function PerformancePage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const scope = await analyticsScope(await searchParams);
  const { reviews: recent, findings: rows } = await loadPerformance(scope);
  const [total] = summarize(recent, rows, () => "All reviews");
  const times = stageTimes(recent);
  const failed = recent.filter(
    (r) => r.status === "failed" || r.status === "cancelled",
  );

  return (
    <>
      <AnalyticsHead scope={scope} current="/performance" />
      <p className="muted lede">
        How the reviewers perform. A defect counts once, for the review that
        first found it, so a count of defects does not measure a model. Times
        are UTC.
      </p>
      {total ? (
        <>
          <SummaryTable
            caption="By reviewer model"
            heading="Reviewer model"
            rows={summarize(recent, rows, (r) => modelName(r.reviewerModel))}
            total={total}
          />
          <SummaryTable
            caption="By author agent"
            heading="Author agent"
            rows={summarize(recent, rows, (r) => r.authorAgent ?? "Unknown")}
            total={total}
          />
          <section aria-labelledby="duration">
            <h2 id="duration">Review duration</h2>
            {times.recorded === 0 ? (
              <p className="empty">
                No completed review has stage times yet. A GitHub PR review
                records them when it finishes.
              </p>
            ) : (
              <>
                <p className="muted">
                  {format("count", times.recorded)} of{" "}
                  {format("count", times.completed)} completed reviews have
                  stage times. The others finished before this record began, or
                  did not run on a GitHub PR. A review has no queue time when it
                  had no queued check, or when a second request or the Settings
                  page renewed that check. A review that runs no checks has no
                  Verifying time. Stage medians do not add up to the total.
                </p>
                <StageDurations times={times} />
              </>
            )}
          </section>
        </>
      ) : (
        <p className="empty">
          No reviews match these filters. Each PR review appears here after the
          agent checks out the PR.
        </p>
      )}
      <section aria-labelledby="failed">
        <h2 id="failed">Failed reviews</h2>
        {failed.length === 0 ? (
          <p className="empty">
            No review that matches these filters failed or was cancelled.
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
                </tr>
              </thead>
              <tbody>
                {failed.map((r) => (
                  <tr key={r.id}>
                    <td>{utc(r.startedAt)}</td>
                    <td>
                      <Link href={`/reviews/${r.id}`}>
                        {r.repo} #{r.pr}
                      </Link>
                    </td>
                    <td className="mono">{shortSha(r.headSha)}</td>
                    <td>
                      <span className="badge red">{statusLabel(r.status)}</span>
                    </td>
                    <td>{modelName(r.reviewerModel)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
