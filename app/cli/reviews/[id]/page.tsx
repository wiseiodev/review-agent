import { notFound } from "next/navigation";
import { z } from "zod";
import { cliReview, cliReviewLinks } from "../../../../agent/lib/cli-reviews";
import { formatReport } from "../../../../agent/lib/report";
import { accessTo } from "../../../_lib/access";
import { requireUser } from "../../../_lib/user";

export default async function CliReportPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const login = await requireUser();
  const id = z
    .string()
    .uuid()
    .safeParse((await params).id);
  if (!id.success) notFound();
  const row = await cliReview(id.data);
  if (!row || !(await accessTo(login, row.repo))) notFound();
  const links = await cliReviewLinks(row.id);
  return (
    <main className="page">
      <h1>CLI review</h1>
      <section>
        <p>
          {row.repo} · {row.branch} · {row.status}
        </p>
        <p className="mono" style={{ overflowWrap: "anywhere" }}>
          Snapshot {row.treeSha}
        </p>
        <p>
          Model: {row.model ?? "not recorded"} · Estimated model cost:{" "}
          {row.costUsd === null ? "unknown" : `$${row.costUsd.toFixed(4)}`}
        </p>
        <p>
          A clean report can stand in for the PR review of a head with the same
          files and merge base. A report with a finding does not. No report
          replaces the other required checks.
        </p>
      </section>
      <section>
        <h2>Linked pull requests</h2>
        {links.length ? (
          links.map((link) => (
            <p key={`${link.repo}#${link.pr}`}>
              <a href={`https://github.com/${link.repo}/pull/${link.pr}`}>
                {link.repo}#{link.pr}
              </a>{" "}
              —{" "}
              {link.exact
                ? "matching snapshot and base at"
                : "earlier or different snapshot, compared with"}{" "}
              <span className="mono">{link.headSha.slice(0, 9)}</span>
            </p>
          ))
        ) : (
          <p>
            No linked PR yet. AIR links this report when a PR opens from the
            same repository and branch.
          </p>
        )}
      </section>
      <section>
        <h2>Review report</h2>
        <pre
          className="mono"
          style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
        >
          {row.result
            ? formatReport(row.result)
            : "No completed review result is available."}
        </pre>
      </section>
      <GeneratedFiles
        heading="Not reviewed (generated)"
        paths={row.generatedFiles}
      />
      <GeneratedFiles
        heading="Not reviewed (generated), from the uploaded base"
        paths={row.baseGeneratedFiles}
      />
    </main>
  );
}

function GeneratedFiles({
  heading,
  paths,
}: {
  heading: string;
  paths: string[] | null;
}) {
  if (!paths?.length) return null;
  return (
    <section>
      <h2>{heading}</h2>
      <ul className="mono" style={{ overflowWrap: "anywhere" }}>
        {paths.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
    </section>
  );
}
