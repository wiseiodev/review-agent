import { asc, eq, sql } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { deployment } from "../../../../agent/lib/config";
import { getDb } from "../../../../agent/lib/db/client";
import { findings, reviews, routeRules } from "../../../../agent/lib/db/schema";
import { verdictText } from "../../../../agent/lib/publish";
import {
  checkName,
  evidenceName,
  historyNote,
} from "../../../../agent/lib/report";
import {
  CONTEXT_SOURCES,
  findingRef,
  missingHistory,
} from "../../../../agent/lib/review";
import { Notice, type SearchParams } from "../../../_components/notice";
import { SeverityBadge, StatusBadge } from "../../../_components/status";
import { repoAccess } from "../../../_lib/access";
import { dismissFinding } from "../../../_lib/actions";
import {
  duration,
  modelName,
  secondsBetween,
  shortSha,
  usd,
  utc,
} from "../../../_lib/format";

export const metadata: Metadata = { title: "Review" };

// The Vercel project's logs. Each log line is JSON with the session ID, so a
// search for the ID finds the review's lines (AGENTS.md, Logs). The page
// shows the last 30 minutes unless the link gives a range in Unix seconds, so
// the range runs from a minute before the review to five minutes after it.
function sessionLogs(
  { team, project }: { team: string; project: string },
  sessionId: string,
  startedAt: Date,
  finishedAt: Date | null,
) {
  const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
  const start = seconds(startedAt) - 60;
  const end = seconds(finishedAt ?? new Date()) + 300;
  return `https://vercel.com/${team}/${project}/logs?search=${encodeURIComponent(sessionId)}&startDate=${start}&endDate=${end}`;
}

const DONE_WHEN_TONES = { met: "green", "not met": "red", "not checked": "" };

// The Eve channel that started the review (agent/hooks/review-records.ts).
const TRIGGERS: Record<string, string> = {
  http: "API request",
  "channel:github": "GitHub event",
};

// A review can run one command twice, so each key counts the runs.
function keyed(commands: { command: string; exitCode: number }[]) {
  const runs = new Map<string, number>();
  return commands.map((c) => {
    const run = (runs.get(c.command) ?? 0) + 1;
    runs.set(c.command, run);
    return { ...c, key: `${run}:${c.command}` };
  });
}

export default async function ReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const { repos } = await repoAccess();
  const id = z.uuid().safeParse((await params).id).data;
  if (!id) notFound();
  const query = await searchParams;
  const db = getDb();
  const [review] = await db
    .select({ review: reviews, rule: routeRules.name })
    .from(reviews)
    .leftJoin(routeRules, eq(routeRules.id, reviews.routeRuleId))
    .where(eq(reviews.id, id));
  // A repository that the person cannot read on GitHub has no page.
  if (!review || !repos.has(review.review.repo)) notFound();
  const { review: r, rule } = review;
  const canDismiss = repos.get(r.repo) === "write";
  const found = await db
    .select()
    .from(findings)
    .where(eq(findings.reviewId, id))
    .orderBy(
      sql`case ${findings.severity} when 'high' then 0 when 'medium' then 1 else 2 end`,
      asc(findings.file),
      asc(findings.line),
    );
  const github = `https://github.com/${r.repo}`;
  const home = await deployment();
  const history = r.commands
    ? historyNote(
        missingHistory({
          fixedFindings: r.fixedFindings,
          untriggered: found.some((f) => f.trigger === null),
        }),
      )
    : null;

  return (
    <>
      <div className="page-head">
        <p>
          <Link href="/reviews">Reviews</Link>
        </p>
        <h1>
          {r.repo} #{r.pr}
        </h1>
        <p className="verdict">
          <a className="mono" href={`${github}/commit/${r.headSha}`}>
            {shortSha(r.headSha)}
          </a>
          {" · "}
          {r.score === null
            ? "No review result"
            : verdictText(
                r.score,
                found.map((f) => ({
                  severity: f.severity,
                  dismissed: f.dismissedAt,
                })),
              )}
        </p>
        {r.scoreReasons && r.scoreReasons.length > 0 && (
          <ul className="reasons">
            {r.scoreReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
        <ul className="links">
          <li>
            <a href={`${github}/pull/${r.pr}`}>Pull request</a>
          </li>
          <li>
            <a href={`${github}/pull/${r.pr}/checks?sha=${r.headSha}`}>
              Checks for this head
            </a>
          </li>
          {home && (
            <li>
              <a
                href={sessionLogs(home, r.sessionId, r.startedAt, r.finishedAt)}
              >
                Session logs
              </a>
            </li>
          )}
        </ul>
      </div>
      <Notice notice={query.notice} error={query.error} />

      {r.overview && (
        <section aria-labelledby="overview">
          <h2 id="overview">What this PR changes</h2>
          <p className="prose">{r.overview.purpose}</p>
          <ul className="changes">
            {r.overview.changes.map((c) => (
              <li key={c.behavior}>
                {c.behavior}{" "}
                {c.verified ? (
                  <span className="cell-note">
                    <strong>Verified:</strong> {c.verified}
                  </span>
                ) : (
                  <span className="cell-note">
                    <strong>Intended, not verified:</strong> the issue or the PR
                    states it.
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="findings">
        <h2 id="findings">Findings</h2>
        {history && <p className="notice amber">{history}</p>}
        {found.length === 0 ? (
          <p className="empty">
            {r.commands
              ? "This review reported no findings."
              : "This review saved no structured result, so it has no findings here."}
          </p>
        ) : (
          <ol className="findings">
            {found.map((f) => (
              <li key={f.id} className="finding">
                <div className="finding-head">
                  {f.ref && <span className="mono">{findingRef(f.ref)}</span>}
                  <SeverityBadge severity={f.severity} />
                  <a
                    className="mono wrap"
                    href={`${github}/blob/${r.headSha}/${f.file}${f.line ? `#L${f.line}` : ""}`}
                  >
                    {f.file}
                    {f.line ? `:${f.line}` : ""}
                  </a>
                  {f.dismissedAt ? (
                    <span className="badge">Dismissed</span>
                  ) : (
                    <StatusBadge status={f.status} />
                  )}
                </div>
                <p className="claim">{f.claim}</p>
                <dl className="finding-body">
                  {f.trigger && (
                    <>
                      <dt>Trigger</dt>
                      <dd className="prose">{f.trigger}</dd>
                    </>
                  )}
                  <dt>Impact</dt>
                  <dd className="prose">{f.failure}</dd>
                  <dt>{evidenceName(f.proof)}</dt>
                  <dd className="prose">{f.evidence}</dd>
                  {f.fix && (
                    <>
                      <dt>Fix direction</dt>
                      <dd className="prose">{f.fix}</dd>
                    </>
                  )}
                  {f.reproduction?.twoHead && (
                    <>
                      <dt>Broken by the push</dt>
                      <dd className="prose">
                        The finding's test passed at{" "}
                        {f.reproduction.twoHead.lastHead.slice(0, 7)}, the last
                        reviewed head, and exited{" "}
                        {f.reproduction.twoHead.exitAtHead} at this head.
                      </dd>
                    </>
                  )}
                  {f.closingChecks && (
                    <>
                      <dt>Fixed when</dt>
                      <dd className="prose">
                        <ol>
                          {f.closingChecks.map((check) => (
                            <li key={check}>{check}</li>
                          ))}
                        </ol>
                      </dd>
                    </>
                  )}
                  {f.failingChecks && (
                    <>
                      <dt>Still failing</dt>
                      <dd className="prose">
                        Closing checks {f.failingChecks.join(", ")} of the first
                        report
                      </dd>
                    </>
                  )}
                </dl>
                {f.dismissedAt ? (
                  <p className="dismissal">
                    {f.dismissedBy} dismissed this on {utc(f.dismissedAt)}:{" "}
                    {f.dismissedReason}
                  </p>
                ) : canDismiss ? (
                  <form action={dismissFinding} className="dismiss">
                    <input type="hidden" name="id" value={f.id} />
                    <input type="hidden" name="reviewId" value={r.id} />
                    <label htmlFor={`reason-${f.id}`}>Reason to dismiss</label>
                    <textarea
                      id={`reason-${f.id}`}
                      name="reason"
                      required
                      maxLength={2000}
                      rows={2}
                    />
                    <button type="submit" className="button quiet">
                      Dismiss finding
                    </button>
                  </form>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      {r.summary && (
        <section aria-labelledby="summary">
          <h2 id="summary">Summary</h2>
          <p className="prose">{r.summary}</p>
        </section>
      )}

      {r.checksNotRun && r.checksNotRun.length > 0 && (
        <section aria-labelledby="not-run">
          <h2 id="not-run">Checks that could not run</h2>
          <ul className="changes">
            {r.checksNotRun.map((c) => (
              <li key={`${c.check}:${c.reason}`}>
                <strong>{checkName(c.check)}:</strong> {c.reason}
              </li>
            ))}
          </ul>
        </section>
      )}

      {r.unavailableContext && r.unavailableContext.length > 0 && (
        <section aria-labelledby="unavailable">
          <h2 id="unavailable">Unavailable context</h2>
          <ul className="changes">
            {r.unavailableContext.map((u) => (
              <li key={u.source}>
                <strong>{CONTEXT_SOURCES[u.source]}:</strong> {u.reason}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby="done-when">
        <h2 id="done-when">Done-when results</h2>
        {r.doneWhen && r.doneWhen.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col">Result</th>
                  <th scope="col">Note</th>
                </tr>
              </thead>
              <tbody>
                {r.doneWhen.map((d) => (
                  <tr key={d.item}>
                    <td>{d.item}</td>
                    <td className="nowrap">
                      <span className={`badge ${DONE_WHEN_TONES[d.status]}`}>
                        {d.status[0].toUpperCase() + d.status.slice(1)}
                      </span>
                    </td>
                    <td>{d.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">This review recorded no Done-when results.</p>
        )}
      </section>

      <section aria-labelledby="commands">
        <h2 id="commands">Commands</h2>
        {r.commands && r.commands.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Command</th>
                  <th scope="col" className="number">
                    Exit code
                  </th>
                </tr>
              </thead>
              <tbody>
                {keyed(r.commands).map((c) => (
                  <tr key={c.key}>
                    <td className="mono wrap">{c.command}</td>
                    <td className="number">
                      {c.exitCode === 0 ? (
                        "0"
                      ) : (
                        <span className="badge red">{c.exitCode}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">This review recorded no commands.</p>
        )}
      </section>

      <section aria-labelledby="details">
        <h2 id="details">Review details</h2>
        <dl className="facts">
          <div>
            <dt>Result</dt>
            <dd>
              <StatusBadge status={r.status} />
            </dd>
          </div>
          <div>
            <dt>Check</dt>
            <dd>
              {r.conclusion ? <StatusBadge status={r.conclusion} /> : "Not set"}
            </dd>
          </div>
          <div>
            <dt>Reviewer</dt>
            <dd>
              {modelName(r.reviewerModel)}
              {r.refusedModel && (
                <span className="cell-note">
                  After {modelName(r.refusedModel)} refused
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Author</dt>
            <dd>
              {r.authorAgent ?? "Unknown"}
              {r.authorModel && (
                <span className="cell-note">{r.authorModel}</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Routing rule</dt>
            <dd>{rule ?? "None matched"}</dd>
          </div>
          <div>
            <dt>Started by</dt>
            <dd>{TRIGGERS[r.trigger] ?? r.trigger}</dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{utc(r.startedAt)}</dd>
          </div>
          <div>
            <dt>Time</dt>
            <dd>{duration(secondsBetween(r.startedAt, r.finishedAt))}</dd>
          </div>
          <div>
            <dt>Cost</dt>
            <dd>
              {usd(r.costUsd)}
              {r.compacted && (
                <span className="cell-note">Can leave out one compaction</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Session</dt>
            <dd className="mono wrap">{r.sessionId}</dd>
          </div>
        </dl>
      </section>
    </>
  );
}
