import { asc, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import { getDb } from "../../../agent/lib/db/client";
import { repoSettings } from "../../../agent/lib/db/schema";
import { BOT_NAME } from "../../../agent/lib/github";
import { GPT_ROUTE_MODELS, MODEL_NAMES } from "../../../agent/lib/models";
import {
  monthlySpend,
  type Skip,
  skipReason,
} from "../../../agent/lib/settings";
import { Notice, type SearchParams } from "../../_components/notice";
import { repoAccess, writable } from "../../_lib/access";
import { enrollRepo, saveSettings, startOpenReviews } from "../../_lib/actions";
import { usd } from "../../_lib/format";
import { NOT_STARTED, unreviewedPulls } from "../../_lib/open-reviews";

export const metadata: Metadata = { title: "Settings" };

// The count of open PRs without a review of their head and the action that
// starts them. A repository's settings can stop the action, and the
// section then says why. Null means that GitHub could not be read.
function OpenReviews({
  repo,
  count,
  skip,
  pendingPricing,
}: {
  repo: string;
  count: number | null;
  skip: Skip | null;
  pendingPricing: boolean;
}) {
  if (count === null) {
    return (
      <p className="muted">
        Could not read the open PRs from GitHub. Reload the page to try again.
      </p>
    );
  }
  if (count === 0) {
    return <p className="muted">Each open PR has a review of its head.</p>;
  }
  const reviews = `${count} ${count === 1 ? "review" : "reviews"}`;
  return (
    <div className="open-reviews">
      <p>
        {count} open {count === 1 ? "PR has" : "PRs have"} no review of the
        current head.
      </p>
      {skip ? (
        <p className="hint">
          {skip === "budget" && pendingPricing
            ? "Some review costs are awaiting pricing. New reviews cannot start while those costs are unknown."
            : NOT_STARTED[skip]}
        </p>
      ) : (
        <form action={startOpenReviews} className="form-actions">
          <input type="hidden" name="repo" value={repo} />
          <button type="submit" className="button quiet">
            Start {reviews}
          </button>
          <p className="hint">
            Each review costs money, posts its check and its PR review, and
            appears on the Reviews page. No PR comment is posted.
          </p>
        </form>
      )}
    </div>
  );
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const names = writable((await repoAccess()).repos);
  const query = await searchParams;
  const db = getDb();
  const repos = await db
    .select()
    .from(repoSettings)
    .where(inArray(repoSettings.repo, names))
    .orderBy(asc(repoSettings.repo));
  const spent = new Map(
    await Promise.all(
      repos.map(async (s) => [s.repo, await monthlySpend(s.repo, db)] as const),
    ),
  );
  const unreviewed = new Map(
    await Promise.all(
      repos.map(async (s) => {
        const count = await unreviewedPulls(s.repo).then(
          (pulls) => pulls.length,
          () => null,
        );
        return [s.repo, count] as const;
      }),
    ),
  );

  return (
    <>
      <div className="page-head">
        <h1>Settings</h1>
        <p className="muted">
          The agent reads these settings for each GitHub event, so the next
          review follows a change. No deploy is needed. This page lists each
          enrolled repository that you can write to on GitHub.
        </p>
      </div>
      <Notice notice={query.notice} error={query.error} />
      {repos.map((s) => (
        <section
          key={s.repo}
          aria-labelledby={`repo-${s.repo}`}
          className="repo"
        >
          <h2 id={`repo-${s.repo}`}>{s.repo}</h2>
          <p className="muted">
            {usd(spent.get(s.repo)?.spentUsd ?? 0)} spent on PR and CLI reviews
            this month (UTC).
            {spent.get(s.repo)?.pendingPricing
              ? " Additional usage is awaiting pricing."
              : ""}
          </p>
          <OpenReviews
            repo={s.repo}
            count={unreviewed.get(s.repo) ?? null}
            skip={skipReason(
              s,
              spent.get(s.repo)?.spentUsd ?? 0,
              spent.get(s.repo)?.pendingPricing ?? false,
            )}
            pendingPricing={spent.get(s.repo)?.pendingPricing ?? false}
          />
          <form action={saveSettings} className="form-grid">
            <input type="hidden" name="repo" value={s.repo} />
            <div className="field">
              <label htmlFor={`cliServices-${s.repo}`}>
                CLI service projects
              </label>
              <input
                id={`cliServices-${s.repo}`}
                name="cliServiceProjects"
                defaultValue={s.cliServiceProjects.join(" ")}
                placeholder="prj_…"
              />
              <p className="hint">
                Allow these Vercel projects of your team to request local
                reviews in Production. Separate project IDs with spaces. An
                empty field allows no service. Services use the repository
                budget and cannot change settings or bypass PR checks.
              </p>
            </div>
            <div className="field checkbox">
              <input
                type="checkbox"
                id={`enabled-${s.repo}`}
                name="enabled"
                defaultChecked={s.enabled}
              />
              <label htmlFor={`enabled-${s.repo}`}>Reviews are on</label>
              <p className="hint">
                Off starts no review, and the check on each open PR passes, as
                in paused mode.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`trigger-${s.repo}`}>Start a review</label>
              <select
                id={`trigger-${s.repo}`}
                name="triggerPolicy"
                defaultValue={s.triggerPolicy}
              >
                <option value="every_push">On open and each push</option>
                <option value="run_checks">With the run-checks label</option>
                <option value="mentions">
                  Only when a comment names the agent
                </option>
              </select>
              <p className="hint">
                The run-checks option reviews a ready PR when it opens, when the
                label is added, and on each push while it has the label. A
                comment that names the agent starts a review with any option.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`gate-${s.repo}`}>Gate mode</label>
              <select
                id={`gate-${s.repo}`}
                name="gateMode"
                defaultValue={s.gateMode}
              >
                <option value="advisory">Advisory</option>
                <option value="blocking">Blocking</option>
                <option value="paused">Paused</option>
              </select>
              <p className="hint">
                Advisory checks always pass. Blocking fails the check while the
                review has an undismissed finding at the blocking severity.
                Paused starts no review, and the check passes. A change updates
                the check on each open PR.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`severity-${s.repo}`}>Blocking severity</label>
              <select
                id={`severity-${s.repo}`}
                name="blockSeverity"
                defaultValue={s.blockSeverity}
              >
                <option value="high">High</option>
                <option value="medium">Medium and above</option>
                <option value="low">Low and above</option>
              </select>
              <p className="hint">
                In blocking mode, an undismissed finding at this severity or
                above fails the check. Reviews report Medium and High findings
                only.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`budget-${s.repo}`}>Monthly budget (USD)</label>
              <input
                id={`budget-${s.repo}`}
                name="monthlyBudgetUsd"
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                placeholder="No budget"
                defaultValue={s.monthlyBudgetUsd ?? ""}
              />
              <p className="hint">
                When this month's review cost reaches the budget, no new review
                starts until the next month.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`limit-${s.repo}`}>
                Automatic reviews per PR
              </label>
              <input
                id={`limit-${s.repo}`}
                name="prReviewLimit"
                type="number"
                inputMode="numeric"
                min="1"
                max="100"
                step="1"
                placeholder="No limit"
                defaultValue={s.prReviewLimit ?? ""}
              />
              <p className="hint">
                After a PR has this many reviews, a push gets a passing check
                and no review. A PR comment that names the agent still starts
                one.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`threads-${s.repo}`}>
                New finding threads per review
              </label>
              <input
                id={`threads-${s.repo}`}
                name="findingThreadLimit"
                type="number"
                inputMode="numeric"
                required
                min="0"
                max="50"
                step="1"
                defaultValue={s.findingThreadLimit}
              />
              <p className="hint">
                A review opens at most this many new threads, and its body gives
                the other findings in full. At 0, a review opens no thread. A
                finding without a thread still counts for the gate.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`route-${s.repo}`}>GPT route</label>
              <select
                id={`route-${s.repo}`}
                name="gptRoute"
                defaultValue={s.gptRoute}
              >
                {Object.entries(GPT_ROUTE_MODELS).map(([route, model]) => (
                  <option key={route} value={route}>
                    {MODEL_NAMES[model]}
                  </option>
                ))}
              </select>
              <p className="hint">
                Reviews a PR that Claude wrote or that has no known author.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`vcpus-${s.repo}`}>Sandbox size</label>
              <select
                id={`vcpus-${s.repo}`}
                name="sandboxVcpus"
                defaultValue={String(s.sandboxVcpus)}
              >
                <option value="2">2 vCPUs, 4 GB</option>
                <option value="4">4 vCPUs, 8 GB</option>
                <option value="8">8 vCPUs, 16 GB</option>
              </select>
              <p className="hint">
                Vercel bills the sandbox memory for each minute of a review. The
                next review on each PR uses a new size.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`node-${s.repo}`}>Node version</label>
              <input
                id={`node-${s.repo}`}
                name="nodeVersion"
                required
                autoComplete="off"
                spellCheck={false}
                className="mono"
                defaultValue={s.nodeVersion}
              />
              <p className="hint">
                The exact version, such as 24.22.1. A review installs it when
                the sandbox has another version.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`pm-${s.repo}`}>Package manager</label>
              <input
                id={`pm-${s.repo}`}
                name="packageManager"
                required
                autoComplete="off"
                spellCheck={false}
                className="mono"
                defaultValue={s.packageManager}
              />
              <p className="hint">
                pnpm or npm with an exact version, such as pnpm@11.18.0. A
                review installs it when the sandbox has another version. In a
                checkout whose package.json names a pnpm version, pnpm runs that
                version, as CI does.
              </p>
            </div>
            <div className="field">
              <label htmlFor={`rust-${s.repo}`}>Rust toolchain</label>
              <input
                id={`rust-${s.repo}`}
                name="rustToolchain"
                maxLength={40}
                placeholder="No Rust"
                autoComplete="off"
                spellCheck={false}
                className="mono"
                defaultValue={s.rustToolchain ?? ""}
              />
              <p className="hint">
                An exact version, such as 1.99.1, or a dated nightly. A review
                installs it with rustup. In a checkout with a
                rust-toolchain.toml, cargo runs that toolchain, as CI does.
              </p>
            </div>
            <div className="field wide">
              <label htmlFor={`install-${s.repo}`}>Install command</label>
              <input
                id={`install-${s.repo}`}
                name="installCommand"
                required
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
                className="mono"
                defaultValue={s.installCommand}
              />
              <p className="hint">
                A review runs it once in the checkout, before it runs tests.
              </p>
            </div>
            <div className="field wide">
              <label htmlFor={`test-${s.repo}`}>
                Test command for one file
              </label>
              <input
                id={`test-${s.repo}`}
                name="testCommand"
                maxLength={200}
                placeholder="From the repository's rules"
                autoComplete="off"
                spellCheck={false}
                className="mono"
                defaultValue={s.testCommand ?? ""}
              />
              <p className="hint">
                Write {"<file>"} where the test file goes, or {"<filter>"} where
                a test name filter goes, as cargo test takes it. When it is
                empty, a review takes the command from the repository's
                AGENTS.md.
              </p>
            </div>
            <div className="form-actions">
              <button type="submit" className="button">
                Save {s.repo}
              </button>
            </div>
          </form>
        </section>
      ))}
      <section aria-labelledby="enroll" className="repo">
        <h2 id="enroll">Enroll a repository</h2>
        <p className="muted">
          The agent reviews only enrolled repositories. To enroll one, you need
          write access to it on GitHub. First add the repository to the{" "}
          <a href={`https://github.com/apps/${BOT_NAME}/installations/new`}>
            GitHub App's installation
          </a>
          . Enrollment checks that the installation can reach the repository,
          then turns reviews on with the default settings: a review on open and
          each push, and a check that always passes. It reads the Node version,
          the package manager, and the test command from the default branch.
        </p>
        <form action={enrollRepo} className="form-grid">
          <div className="field">
            <label htmlFor="enroll-repo">Repository</label>
            <input
              id="enroll-repo"
              name="repo"
              required
              placeholder="owner/name"
              autoComplete="off"
              spellCheck={false}
              className="mono"
            />
          </div>
          <div className="form-actions">
            <button type="submit" className="button">
              Enroll
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
