import { asc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { getDb } from "../../../agent/lib/db/client";
import { routeRules } from "../../../agent/lib/db/schema";
import { MODEL_NAMES } from "../../../agent/lib/models";
import { Notice, one, type SearchParams } from "../../_components/notice";
import {
  MoveButtons,
  RepoTabs,
  RetireButton,
} from "../../_components/repo-tabs";
import { repoAccess, writable } from "../../_lib/access";
import { moveRule, retireRule, saveRule } from "../../_lib/actions";
import { modelName, REASONING, usd, utc } from "../../_lib/format";

export const metadata: Metadata = { title: "Routing" };

type Rule = typeof routeRules.$inferSelect;

function RuleEditor({ repo, rule }: { repo: string; rule: Rule | null }) {
  const page = `/routing?repo=${encodeURIComponent(repo)}`;
  return (
    <section aria-labelledby="editor" className="editor">
      <h2 id="editor">{rule ? `Edit ${rule.name}` : "Add a rule"}</h2>
      <form action={saveRule} className="form-grid">
        <input type="hidden" name="id" value={rule?.id ?? "new"} />
        <input type="hidden" name="repo" value={repo} />
        <div className="field">
          <label htmlFor="rule-name">Name</label>
          <input
            id="rule-name"
            name="name"
            required
            maxLength={100}
            defaultValue={rule?.name}
          />
        </div>
        <div className="field wide">
          <label htmlFor="rule-paths">Path globs, one on each line</label>
          <textarea
            id="rule-paths"
            name="paths"
            required
            rows={4}
            className="mono"
            defaultValue={rule?.paths.join("\n")}
          />
          <p className="hint">
            ** matches any number of folders, and * matches within one folder.
          </p>
        </div>
        <div className="field">
          <label htmlFor="rule-match">Matches when</label>
          <select
            id="rule-match"
            name="match"
            defaultValue={rule?.match ?? "any"}
          >
            <option value="any">Any changed path matches</option>
            <option value="all">Every changed path matches</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="rule-model">Reviewer model</label>
          <select
            id="rule-model"
            name="modelOverride"
            defaultValue={rule?.modelOverride ?? ""}
          >
            <option value="">Chosen by the PR's author</option>
            {Object.entries(MODEL_NAMES).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="rule-reasoning">Reasoning effort</label>
          <select
            id="rule-reasoning"
            name="reasoning"
            defaultValue={rule?.reasoning ?? "high"}
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="xhigh">Extra high</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="rule-cost">Cost limit per review (USD)</label>
          <input
            id="rule-cost"
            name="costLimitUsd"
            type="number"
            inputMode="decimal"
            required
            min="0.01"
            step="0.01"
            defaultValue={rule?.costLimitUsd}
          />
        </div>
        <div className="form-actions">
          <button type="submit" className="button">
            Save rule
          </button>
          <Link href={page} className="button quiet">
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}

export default async function RoutingPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const repos = writable((await repoAccess()).repos);
  const query = await searchParams;
  const db = getDb();
  const repo = repos.find((r) => r === one(query.repo)) ?? repos[0];
  const rules = repo
    ? await db
        .select()
        .from(routeRules)
        .where(eq(routeRules.repo, repo))
        .orderBy(asc(routeRules.position), asc(routeRules.id))
    : [];
  const active = rules.filter((r) => !r.retiredAt);
  const retired = rules.filter((r) => r.retiredAt);
  const edit = one(query.edit);
  const editing =
    edit === "new" ? null : (rules.find((r) => r.id === edit) ?? undefined);
  const page = `/routing?repo=${encodeURIComponent(repo ?? "")}`;

  return (
    <>
      <div className="page-head">
        <h1>Routing</h1>
        <p className="muted">
          A review takes the first active rule, from the top, whose paths match
          its changed files. The rule sets the reasoning effort and the cost
          limit, and can choose the reviewer.
        </p>
      </div>
      <RepoTabs path="/routing" repos={repos} current={repo ?? ""} />
      <Notice notice={query.notice} error={query.error} />
      {repo && editing !== undefined && (
        <RuleEditor repo={repo} rule={editing} />
      )}
      {repo && (
        <section aria-labelledby="active">
          <div className="section-head">
            <h2 id="active">Active rules</h2>
            <Link href={`${page}&edit=new`} className="button quiet">
              Add a rule
            </Link>
          </div>
          {active.length === 0 ? (
            <p className="empty">
              No active rules. Each review uses high reasoning and a $10 limit
              until a rule matches.
            </p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col" className="number">
                      Order
                    </th>
                    <th scope="col">Name</th>
                    <th scope="col">Paths</th>
                    <th scope="col">Reviewer</th>
                    <th scope="col">Reasoning</th>
                    <th scope="col" className="number">
                      Cost limit
                    </th>
                    <th scope="col">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {active.map((rule, i) => (
                    <tr key={rule.id}>
                      <td className="number">{i + 1}</td>
                      <th scope="row">{rule.name}</th>
                      <td>
                        <span className="cell-note">
                          {rule.match === "all"
                            ? "Every path matches"
                            : "Any path matches"}
                        </span>
                        <span className="mono wrap">
                          {rule.paths.join(", ")}
                        </span>
                      </td>
                      <td className="nowrap">
                        {rule.modelOverride
                          ? modelName(rule.modelOverride)
                          : "By author"}
                      </td>
                      <td className="nowrap">{REASONING[rule.reasoning]}</td>
                      <td className="number">{usd(rule.costLimitUsd)}</td>
                      <td>
                        <div className="row-actions">
                          <Link
                            href={`${page}&edit=${rule.id}`}
                            className="button quiet small"
                            aria-label={`Edit ${rule.name}`}
                          >
                            Edit
                          </Link>
                          <MoveButtons
                            action={moveRule}
                            id={rule.id}
                            repo={repo}
                            first={i === 0}
                            last={i === active.length - 1}
                            label={rule.name}
                          />
                          <RetireButton
                            action={retireRule}
                            id={rule.id}
                            repo={repo}
                            retire="retire"
                            label={rule.name}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {retired.length > 0 && repo && (
        <section aria-labelledby="retired">
          <h2 id="retired">Retired rules</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Paths</th>
                  <th scope="col">Retired</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {retired.map((rule) => (
                  <tr key={rule.id}>
                    <th scope="row">{rule.name}</th>
                    <td className="mono wrap">{rule.paths.join(", ")}</td>
                    <td className="nowrap">{utc(rule.retiredAt)}</td>
                    <td>
                      <RetireButton
                        action={retireRule}
                        id={rule.id}
                        repo={repo}
                        retire="restore"
                        label={rule.name}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
