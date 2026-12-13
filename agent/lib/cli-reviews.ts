import { and, desc, eq, isNotNull, lt, notInArray } from "drizzle-orm";
import { cliConfiguration, configurationHash } from "./cli-configuration";
import { cliServiceProject } from "./cli-service-auth";
import { matchesSnapshot } from "./cli-snapshot";
import { ADMIN_URL } from "./config";
import { type Db, getDb } from "./db/client";
import { cliReviewPrs, cliReviews } from "./db/schema";
import { githubJson } from "./github";

export function cliReviewId(ctx: {
  channel?: { kind?: string };
  session: {
    id?: string;
    auth?: {
      current?: {
        authenticator: string;
        attributes: Record<string, unknown>;
      } | null;
    };
  };
}) {
  const auth = ctx.session.auth?.current;
  const id = auth?.attributes.cliReviewId;
  return auth?.authenticator === "air-cli" && typeof id === "string"
    ? id
    : null;
}

export async function cliReview(id: string) {
  const [review] = await getDb()
    .select()
    .from(cliReviews)
    .where(eq(cliReviews.id, id));
  return review ?? null;
}

export function eligiblePredecessor<
  T extends Pick<
    typeof cliReviews.$inferSelect,
    "actor" | "repo" | "branch" | "baseSha" | "mode" | "status" | "result"
  >,
>(
  prior: T | null,
  actor: string,
  snapshot: Pick<
    typeof cliReviews.$inferSelect,
    "repo" | "baseSha" | "branch" | "mode"
  >,
) {
  return prior?.status === "completed" &&
    prior.result &&
    prior.actor === actor &&
    prior.repo === snapshot.repo &&
    prior.baseSha === snapshot.baseSha &&
    prior.branch === snapshot.branch &&
    prior.mode === snapshot.mode
    ? prior
    : null;
}

/**
 * The review that a new review continues from when its request names none: the
 * actor's newest eligible review of the branch. So a later round checks the
 * earlier findings before it looks for new ones.
 */
export async function defaultPredecessor(
  actor: string,
  snapshot: Pick<
    typeof cliReviews.$inferSelect,
    "repo" | "baseSha" | "branch" | "mode"
  >,
) {
  const [newest] = await getDb()
    .select({
      id: cliReviews.id,
      actor: cliReviews.actor,
      repo: cliReviews.repo,
      branch: cliReviews.branch,
      baseSha: cliReviews.baseSha,
      mode: cliReviews.mode,
      status: cliReviews.status,
      result: cliReviews.result,
    })
    .from(cliReviews)
    .where(
      and(
        eq(cliReviews.repo, snapshot.repo),
        eq(cliReviews.branch, snapshot.branch),
        eq(cliReviews.actor, actor),
        eq(cliReviews.baseSha, snapshot.baseSha),
        eq(cliReviews.mode, snapshot.mode),
        eq(cliReviews.status, "completed"),
        isNotNull(cliReviews.result),
      ),
    )
    .orderBy(desc(cliReviews.startedAt))
    .limit(1);
  return eligiblePredecessor(newest ?? null, actor, snapshot)?.id ?? null;
}

export async function expireCliUploads() {
  await getDb()
    .update(cliReviews)
    .set({ payload: null })
    .where(lt(cliReviews.startedAt, new Date(Date.now() - 24 * 60 * 60_000)));
}

interface PullRequest {
  number: number;
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { sha: string };
}

/** What a PR's head compares as: its commit, its tree, and its merge base. */
export interface Comparison {
  headSha: string;
  treeSha: string;
  baseSha: string;
}

async function withinAssociationDeadline<T>(
  associate: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("CLI association timed out."));
    }, 10_000);
  });
  try {
    return await Promise.race([associate(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Links the PR's CLI reviews to its head, and returns what it compared them
 * with. Null when the repository has no CLI review, or the head is a fork's.
 */
export function linkCliReviews(repo: string, pr: number, explicitId?: string) {
  return withinAssociationDeadline((signal) =>
    associateCliReviews(repo, pr, explicitId, signal),
  );
}

async function associateCliReviews(
  repo: string,
  pr: number,
  explicitId: string | undefined,
  signal: AbortSignal,
): Promise<Comparison | null> {
  const db = getDb();
  const candidates = await db
    .select({
      id: cliReviews.id,
      repo: cliReviews.repo,
      branch: cliReviews.branch,
      baseSha: cliReviews.baseSha,
      treeSha: cliReviews.treeSha,
      mode: cliReviews.mode,
    })
    .from(cliReviews)
    .where(eq(cliReviews.repo, repo));
  if (!candidates.length) return null;
  const pull = await githubJson<PullRequest>(
    `/repos/${repo}/pulls/${pr}`,
    signal,
  );
  // Branch names on a fork do not identify work in the enrolled repository.
  if (pull.head.repo?.full_name.toLowerCase() !== repo.toLowerCase())
    return null;
  const earlier = await db
    .select({ id: cliReviewPrs.reviewId })
    .from(cliReviewPrs)
    .where(and(eq(cliReviewPrs.repo, repo), eq(cliReviewPrs.pr, pr)));
  const ids = new Set([
    ...earlier.map((row) => row.id),
    ...(explicitId ? [explicitId] : []),
  ]);
  const [commit, comparison] = await Promise.all([
    githubJson<{ tree: { sha: string } }>(
      `/repos/${repo}/git/commits/${pull.head.sha}`,
      signal,
    ),
    githubJson<{ merge_base_commit: { sha: string } }>(
      `/repos/${repo}/compare/${pull.base.sha}...${pull.head.sha}`,
      signal,
    ),
  ]);
  const exactMatch = (candidate: (typeof candidates)[number]) =>
    candidate.mode !== "staged" &&
    matchesSnapshot(candidate, {
      treeSha: commit.tree.sha,
      baseSha: comparison.merge_base_commit.sha,
    });
  const branches = new Set([
    pull.head.ref,
    ...candidates.filter(exactMatch).map((candidate) => candidate.branch),
  ]);
  for (const candidate of candidates) {
    signal.throwIfAborted();
    if (!branches.has(candidate.branch) && !ids.has(candidate.id)) continue;
    const exact = exactMatch(candidate);
    await db
      .insert(cliReviewPrs)
      .values({
        reviewId: candidate.id,
        repo: candidate.repo,
        pr,
        headSha: pull.head.sha,
        exact,
      })
      .onConflictDoUpdate({
        target: [cliReviewPrs.reviewId, cliReviewPrs.repo, cliReviewPrs.pr],
        set: { headSha: pull.head.sha, exact },
      });
  }
  return {
    headSha: pull.head.sha,
    treeSha: commit.tree.sha,
    baseSha: comparison.merge_base_commit.sha,
  };
}

export async function linkOpenCliReviews(repo: string, branch: string) {
  await withinAssociationDeadline(async (signal) => {
    const owner = repo.split("/")[0];
    const pulls = await githubJson<{ number: number }[]>(
      `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`,
      signal,
    );
    for (const pull of pulls)
      await associateCliReviews(repo, pull.number, undefined, signal);
  });
}

export async function cliReviewLinks(reviewId: string) {
  const read = () =>
    getDb()
      .select()
      .from(cliReviewPrs)
      .where(eq(cliReviewPrs.reviewId, reviewId));
  const links = await read();
  const unread = new Set<string>();
  await Promise.all(
    links.map(async (link) => {
      await linkCliReviews(link.repo, link.pr).catch(() => {
        unread.add(`${link.repo}#${link.pr}`);
      });
    }),
  );
  return (await read()).map((link) =>
    unread.has(`${link.repo}#${link.pr}`) ? { ...link, exact: false } : link,
  );
}

/** The admin's page of a CLI review. */
export const cliReviewUrl = (id: string) => `${ADMIN_URL}/cli/reviews/${id}`;

/**
 * The CLI reviews of a tree and its merge base that completed or can still
 * complete, newest first: each one that did not fail and was not
 * cancelled. A review whose cancel is pending can still run and save a result.
 * The PR's check reads each review's own tree and base. It does not read the
 * PR links, because each report refresh writes them again, and they never
 * mark a staged review.
 */
export function cliReviewsOf(
  repo: string,
  { treeSha, baseSha }: Pick<Comparison, "treeSha" | "baseSha">,
  db: Pick<Db, "select"> = getDb(),
) {
  return db
    .select({
      id: cliReviews.id,
      actor: cliReviews.actor,
      mode: cliReviews.mode,
      status: cliReviews.status,
      result: cliReviews.result,
      configuration: cliReviews.configuration,
      generatedFiles: cliReviews.generatedFiles,
      baseGeneratedFiles: cliReviews.baseGeneratedFiles,
    })
    .from(cliReviews)
    .where(
      and(
        eq(cliReviews.repo, repo),
        eq(cliReviews.treeSha, treeSha),
        eq(cliReviews.baseSha, baseSha),
        notInArray(cliReviews.status, ["failed", "cancelled"]),
      ),
    )
    .orderBy(desc(cliReviews.startedAt));
}

/** The hash of the repository's current configuration, which `cleanCliReviews` compares. */
export const currentConfiguration = async (
  repo: string,
  db?: Pick<Db, "select">,
) => configurationHash(await cliConfiguration(repo, db));

/**
 * The reviews among `covering` that can conclude a PR's check, newest first.
 * `covering` is the reviews of the head's tree and merge base (`cliReviewsOf`).
 * One of them with a finding, without a result, or still running leaves none,
 * in each mode, so a second run cannot replace a review with findings. Each
 * returned review has a score of 5 under the repository's current configuration
 * (`current`), and it reviewed the commit's files, not a staged index. It left
 * out no generated file, in the change or in a base that the CLI uploaded. A
 * person asked for it: a service's review, such as a Factory worker's, cannot
 * replace the PR gate.
 */
export function cleanCliReviews(
  covering: Awaited<ReturnType<typeof cliReviewsOf>>,
  current: string,
): string[] {
  if (
    covering.length === 0 ||
    covering.some(
      (review) =>
        review.status !== "completed" || review.result?.findings.length !== 0,
    )
  )
    return [];
  return covering
    .filter(
      (review) =>
        review.mode !== "staged" &&
        review.result?.score === 5 &&
        review.generatedFiles.length === 0 &&
        !review.baseGeneratedFiles?.length &&
        !cliServiceProject(review.actor) &&
        review.configuration &&
        configurationHash(review.configuration) === current,
    )
    .map((review) => review.id);
}

export async function cliPrReport(repo: string, pr: number, headSha: string) {
  const refreshed = await linkCliReviews(repo, pr)
    .then(() => true)
    .catch(() => false);
  const linked = await getDb()
    .select({
      id: cliReviews.id,
      status: cliReviews.status,
      score: cliReviews.result,
      exact: cliReviewPrs.exact,
      head: cliReviewPrs.headSha,
    })
    .from(cliReviewPrs)
    .innerJoin(cliReviews, eq(cliReviews.id, cliReviewPrs.reviewId))
    .where(and(eq(cliReviewPrs.repo, repo), eq(cliReviewPrs.pr, pr)))
    .orderBy(desc(cliReviews.startedAt))
    .limit(20);
  if (!linked.length) return "";
  return (
    "\n\n### CLI reviews\n\nThese reports provide earlier context. The PR review and required checks still apply.\n\n" +
    linked
      .map((row) => {
        const match =
          refreshed && row.exact && row.head === headSha
            ? "matching snapshot and base"
            : "earlier or different snapshot; does not prove this head";
        return `- [CLI ${row.id.slice(0, 8)}](${cliReviewUrl(row.id)}): ${row.status}${row.score ? `, ${row.score.score}/5` : ""}; ${match}.`;
      })
      .join("\n")
  );
}
