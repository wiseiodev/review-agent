import { desc, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import { getDb } from "../../../agent/lib/db/client";
import { auditEvents } from "../../../agent/lib/db/schema";
import { repoAccess, writable } from "../../_lib/access";
import { utc } from "../../_lib/format";

export const metadata: Metadata = { title: "Changes" };

const ACTIONS: Record<string, string> = {
  "settings.enroll": "Enrolled a repository",
  "settings.update": "Changed settings",
  "route_rule.create": "Added a rule",
  "route_rule.update": "Changed a rule",
  "route_rule.reorder": "Reordered rules",
  "route_rule.retire": "Retired a rule",
  "route_rule.restore": "Restored a rule",
  "lesson.create": "Added a lesson",
  "lesson.update": "Changed a lesson",
  "lesson.reorder": "Reordered lessons",
  "lesson.retire": "Retired a lesson",
  "lesson.restore": "Restored a lesson",
  "lesson_area.update": "Changed an area",
  "finding.dismiss": "Dismissed a finding",
  "reviews.start_open": "Started reviews of open PRs",
};

function Values({ values }: { values: unknown }) {
  if (!values || typeof values !== "object") return <span>—</span>;
  return (
    <dl className="values">
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd className="wrap">
            {Array.isArray(value)
              ? value.join(", ")
              : value === null
                ? "none"
                : String(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export default async function ChangesPage() {
  const repos = writable((await repoAccess()).repos);
  const events = await getDb()
    .select()
    .from(auditEvents)
    .where(inArray(auditEvents.repo, repos))
    .orderBy(desc(auditEvents.at))
    .limit(200);
  return (
    <>
      <div className="page-head">
        <h1>Changes</h1>
        <p className="muted">
          Each change made in the admin, newest first: who made it, when, and
          the values before and after. This page lists the changes to each
          repository that you can write to on GitHub. Times are UTC.
        </p>
      </div>
      {events.length === 0 ? (
        <p className="empty">
          No changes yet. Each settings, routing, lesson, or dismissal change
          appears here.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Who</th>
                <th scope="col">Change</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td className="nowrap">{utc(e.at)}</td>
                  <td className="nowrap">{e.actor}</td>
                  <td>
                    {ACTIONS[e.action] ?? e.action}
                    <span className="cell-note wrap">{e.target}</span>
                  </td>
                  <td>
                    <Values values={e.before} />
                  </td>
                  <td>
                    <Values values={e.after} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
