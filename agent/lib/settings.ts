import { and, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { usageCost } from "./cost";
import { type Db, getDb, type Transaction } from "./db/client";
import {
  cliReviews,
  DEFAULT_INSTALL_COMMAND,
  DEFAULT_NODE_VERSION,
  DEFAULT_PACKAGE_MANAGER,
  DEFAULT_THREAD_LIMIT,
  DEFAULT_VCPUS,
  type GateMode,
  repoSettings,
  reviews,
  type Severity,
  type TriggerPolicy,
} from "./db/schema";

export const RUN_CHECKS_LABEL = "run-checks";

// The action of the pull_request delivery that the admin's Settings page sends
// to start a review of an open PR. GitHub sends no such action.
export const OPEN_REVIEW_ACTION = "open_review_requested";

/** A repository's review sandbox and the commands that its review runs. */
export type Profile = Pick<
  typeof repoSettings.$inferSelect,
  | "sandboxVcpus"
  | "nodeVersion"
  | "packageManager"
  | "rustToolchain"
  | "installCommand"
  | "testCommand"
>;

/** A repository's profile, or the defaults without a row. */
export async function reviewProfile(repo: string): Promise<Profile> {
  const [settings] = await getDb()
    .select({
      sandboxVcpus: repoSettings.sandboxVcpus,
      nodeVersion: repoSettings.nodeVersion,
      packageManager: repoSettings.packageManager,
      rustToolchain: repoSettings.rustToolchain,
      installCommand: repoSettings.installCommand,
      testCommand: repoSettings.testCommand,
    })
    .from(repoSettings)
    .where(eq(repoSettings.repo, repo));
  return (
    settings ?? {
      sandboxVcpus: DEFAULT_VCPUS,
      nodeVersion: DEFAULT_NODE_VERSION,
      packageManager: DEFAULT_PACKAGE_MANAGER,
      rustToolchain: null,
      installCommand: DEFAULT_INSTALL_COMMAND,
      testCommand: null,
    }
  );
}

/**
 * The new finding threads that a review of the repository opens, or the
 * default without a row.
 */
export async function findingThreadLimit(repo: string): Promise<number> {
  const [settings] = await getDb()
    .select({ limit: repoSettings.findingThreadLimit })
    .from(repoSettings)
    .where(eq(repoSettings.repo, repo));
  return settings?.limit ?? DEFAULT_THREAD_LIMIT;
}

export type Skip = "off" | "paused" | "budget" | "limit";

export interface Gate {
  policy: TriggerPolicy;
  // Why the repository's settings start no review, or null.
  skip: Skip | null;
  // How the check concludes.
  mode: GateMode;
  blockSeverity: Severity;
  // The reviews that a PR can have before a push starts none, or null.
  prReviewLimit: number | null;
}

// The gate when the settings cannot be read: every push gets a review that
// never blocks a merge, as before the admin.
export const DEFAULT_GATE: Gate = {
  policy: "every_push",
  skip: null,
  mode: "advisory",
  blockSeverity: "high",
  prReviewLimit: null,
};

// The fields of the webhook's pull_request object that a trigger policy reads.
// Eve passes that object as pullRequest.raw, without the rest of the payload.
interface PullRequest {
  draft?: boolean;
  labels?: { name: string }[];
}

/**
 * Whether a PR event starts a review under a trigger policy. A comment that
 * names the agent starts a review under every policy.
 * - every_push: the PR opens, and each push.
 * - run_checks: a ready PR opens or a draft becomes ready, the run-checks label
 *   is added, and each push while the PR has it. Eve
 *   does not pass the added label, so a label added while the PR has
 *   run-checks starts a review only when no review of the PR's head exists yet.
 * - mentions: no PR event.
 * The admin's request for a review of an open PR starts one under every policy,
 * as a comment does.
 */
export function pullRequestTriggers(
  policy: TriggerPolicy,
  action: string,
  raw: unknown,
  headReviewed = false,
): boolean {
  if (action === OPEN_REVIEW_ACTION) return true;
  const pr = raw as PullRequest;
  const runChecks = (pr.labels ?? []).some((l) => l.name === RUN_CHECKS_LABEL);
  switch (policy) {
    case "every_push":
      return action === "opened" || action === "synchronize";
    case "run_checks":
      return (
        (action === "opened" && pr.draft !== true) ||
        action === "ready_for_review" ||
        (action === "labeled" && runChecks && !headReviewed) ||
        (action === "synchronize" && runChecks)
      );
    case "mentions":
      return false;
  }
}

/** Why a repository's settings and this month's spend start no review. */
export function skipReason(
  settings:
    | Pick<
        typeof repoSettings.$inferSelect,
        "enabled" | "gateMode" | "monthlyBudgetUsd"
      >
    | undefined,
  spentUsd: number,
  pendingPricing = false,
): Skip | null {
  if (!settings) return null;
  if (!settings.enabled) return "off";
  if (settings.gateMode === "paused") return "paused";
  if (
    settings.monthlyBudgetUsd !== null &&
    (pendingPricing || spentUsd >= settings.monthlyBudgetUsd)
  ) {
    return "budget";
  }
  return null;
}

/**
 * Whether a running or completed review of the PR's head has a check run, so a
 * later label starts none and a stopped review keeps that check. A failed or
 * cancelled review does not count, so adding run-checks again retries it, and
 * neither does a review without a check run, such as an eval's. Under the PR's
 * lock, a caller passes the lock's transaction, so a full pool cannot stall it.
 */
export async function headReviewed(
  repo: string,
  pr: number,
  headSha: string,
  db: Transaction | Db = getDb(),
): Promise<boolean> {
  const [review] = await db
    .select({ id: reviews.id })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        eq(reviews.headSha, headSha),
        inArray(reviews.status, ["running", "completed"]),
        isNotNull(reviews.checkRunId),
      ),
    )
    .limit(1);
  return review !== undefined;
}

/**
 * The PR's reviews with a check run that the PR review limit counts:
 * each running review and each completed review with a score. A turn that
 * stopped on a conflict submits no score, so it does not count. As in
 * headReviewed, a failed review and an eval's review do not count.
 */
export async function reviewCount(repo: string, pr: number): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        isNotNull(reviews.checkRunId),
        or(
          eq(reviews.status, "running"),
          and(eq(reviews.status, "completed"), isNotNull(reviews.score)),
        ),
      ),
    );
  return row.count;
}

/**
 * The gate for a PR event under the PR review limit. A new head that
 * the trigger policy reviews gets no review once the PR has the limit of
 * reviews, and a comment that names the agent still starts one. `count` runs
 * only when the limit applies. A failed count reviews the head, as a failed
 * settings read does.
 */
export async function withReviewLimit(
  gate: Gate,
  action: string,
  raw: unknown,
  count: () => Promise<number>,
): Promise<Gate> {
  if (
    gate.skip !== null ||
    gate.prReviewLimit === null ||
    (action !== "opened" && action !== "synchronize") ||
    !pullRequestTriggers(gate.policy, action, raw)
  ) {
    return gate;
  }
  const reviewed = await count().catch(() => 0);
  return reviewed >= gate.prReviewLimit ? { ...gate, skip: "limit" } : gate;
}

/** Monthly spending and pricing recovery, shared by admission and Settings. */
export async function monthlySpend(
  repo: string,
  db: Transaction | Db = getDb(),
) {
  const [month] = await db
    .select({
      spent: sql<number>`coalesce(sum(${reviews.costUsd}), 0)::float8`,
    })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        gte(
          reviews.startedAt,
          sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`,
        ),
      ),
    );
  const unpriced = await db
    .select({ id: cliReviews.id, steps: cliReviews.usageSteps })
    .from(cliReviews)
    .where(
      and(
        eq(cliReviews.repo, repo),
        isNull(cliReviews.costUsd),
        isNotNull(cliReviews.usageSteps),
        gte(
          cliReviews.startedAt,
          sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`,
        ),
      ),
    );
  let pendingPricing = false;
  for (const row of unpriced) {
    const cost = await usageCost(row.steps ?? {});
    if (cost === null) {
      pendingPricing = true;
      break;
    }
    await db
      .update(cliReviews)
      .set({ costUsd: cost })
      .where(and(eq(cliReviews.id, row.id), isNull(cliReviews.costUsd)));
  }
  const [local] = await db
    .select({
      spent: sql<number>`coalesce(sum(${cliReviews.costUsd}), 0)::float8`,
    })
    .from(cliReviews)
    .where(
      and(
        eq(cliReviews.repo, repo),
        gte(
          cliReviews.startedAt,
          sql`date_trunc('month', now() at time zone 'utc') at time zone 'utc'`,
        ),
      ),
    );
  return { spentUsd: month.spent + local.spent, pendingPricing };
}

/**
 * Reads the repository's settings for one GitHub event, so the next event
 * follows an admin change. The month's spend is the cost of the repository's
 * reviews that started in the current UTC calendar month. Null means that the
 * repository is not enrolled: the admin added no settings row for it.
 */
export async function readGate(
  repo: string,
  db: Transaction | Db = getDb(),
): Promise<Gate | null> {
  const [settings] = await db
    .select()
    .from(repoSettings)
    .where(eq(repoSettings.repo, repo));
  let spentUsd = 0;
  let pendingPricing = false;
  if (settings?.monthlyBudgetUsd != null) {
    const monthly = await monthlySpend(repo, db);
    spentUsd = monthly.spentUsd;
    pendingPricing = monthly.pendingPricing;
  }
  if (!settings) return null;
  return {
    policy: settings.triggerPolicy,
    skip: skipReason(settings, spentUsd, pendingPricing),
    mode: settings.gateMode,
    blockSeverity: settings.blockSeverity,
    prReviewLimit: settings.prReviewLimit,
  };
}

/**
 * The gate for a GitHub event, or null when the agent does not review the
 * repository: the admin did not enroll it, or its settings could not be read.
 */
export async function gateFor(repo: string): Promise<Gate | null> {
  return readGate(repo).catch((error: unknown) => {
    console.warn("Could not read the repository settings", {
      repository: repo,
      error,
    });
    return null;
  });
}

/**
 * Whether a GitHub turn posts a check on the repository that checkout_pr
 * checked out. The channel starts a turn only for an enrolled repository, so
 * the turn's own repository needs no read, and a failed read cannot drop its
 * review. Another repository, or a turn whose route names none, needs its
 * settings row.
 */
export async function turnReviews(
  repo: string,
  turnRepo: string | null,
): Promise<boolean> {
  if (repo.toLowerCase() === turnRepo?.toLowerCase()) return true;
  return (await gateFor(repo)) !== null;
}

/**
 * Why a PR event's head gets no review, so its check passes with that reason,
 * or null. A setting can stop a review that the trigger policy starts, such as
 * the review that a run-checks label starts, and the mentions policy reviews
 * no new head. A head that the policy does not review, such as a push without
 * the label under run_checks, gets no check, because a passing check before
 * its review would let the PR merge without it. An event that keeps a reviewed
 * head, such as a label or a draft marked ready, keeps that review's check.
 * The admin's request gets no check when a setting stops it after the page
 * read, because that head can already have a review that a check would hide.
 */
export function unreviewedReason(
  gate: Gate,
  action: string,
  raw: unknown,
  headReviewed = false,
): Skip | "mentions" | null {
  if (action === OPEN_REVIEW_ACTION) return null;
  const newHead = action === "opened" || action === "synchronize";
  if (gate.policy === "mentions") {
    return newHead ? (gate.skip ?? "mentions") : null;
  }
  if (headReviewed && (!newHead || gate.skip === "limit")) return null;
  return gate.skip !== null &&
    pullRequestTriggers(gate.policy, action, raw, headReviewed)
    ? gate.skip
    : null;
}
