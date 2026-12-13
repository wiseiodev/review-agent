import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "../../agent/lib/db/client";
import { pullRequests, reviews } from "../../agent/lib/db/schema";
import { githubGraphql } from "../../agent/lib/github";

/** A review that the GitHub channel ran. An eval's review has another trigger. */
export const fromGithub = eq(reviews.trigger, "channel:github");

const BATCH = 100;
const TIMEOUT_MS = 10_000;
// A filter change loads the page again, so an open PR is not read each time.
const REREAD_MS = 5 * 60 * 1000;

interface Pull {
  title: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  author: { __typename: string; login: string } | null;
}

/** Saves the PRs that GitHub gives, and returns how many it did not give. */
async function readBatch(repo: string, prs: number[]): Promise<number> {
  const [owner, name] = repo.split("/");
  const fields = prs.map((pr) => `p${pr}: pullRequest(number: ${pr}) { ...f }`);
  const { repository } = await githubGraphql<{
    repository: Record<string, Pull | null> | null;
  }>(
    repo,
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { ${fields.join(" ")} }
    }
    fragment f on PullRequest {
      title createdAt mergedAt closedAt author { __typename login }
    }`,
    { owner, name },
    { signal: AbortSignal.timeout(TIMEOUT_MS), partial: true },
  );
  const date = (value: string | null) => (value ? new Date(value) : null);
  const readAt = new Date();
  const found = prs.flatMap((pr) => {
    const pull = repository?.[`p${pr}`];
    return pull ? [{ pr, pull }] : [];
  });
  if (found.length === 0) return prs.length;
  await getDb()
    .insert(pullRequests)
    .values(
      found.map(({ pr, pull }) => {
        return {
          repo,
          pr,
          title: pull.title,
          author:
            pull.author &&
            (pull.author.__typename === "Bot"
              ? `${pull.author.login}[bot]`
              : pull.author.login),
          openedAt: new Date(pull.createdAt),
          mergedAt: date(pull.mergedAt),
          closedAt: date(pull.closedAt),
          readAt,
        };
      }),
    )
    .onConflictDoUpdate({
      target: [pullRequests.repo, pullRequests.pr],
      set: {
        title: sql`excluded.title`,
        author: sql`excluded.author`,
        mergedAt: sql`excluded.merged_at`,
        closedAt: sql`excluded.closed_at`,
        readAt: sql`excluded.read_at`,
      },
    });
  return prs.length - found.length;
}

/**
 * Reads the title, author, and times of each reviewed PR of the repositories
 * that has no row yet or is not merged, and saves them. A closed PR can reopen
 * and merge at any time. Returns the number of PRs that GitHub did not answer
 * for, so their facts are missing or old.
 */
export async function readPulls(repos: string[]): Promise<number> {
  const due = await getDb()
    .selectDistinct({
      repo: reviews.repo,
      pr: reviews.pr,
    })
    .from(reviews)
    .leftJoin(
      pullRequests,
      and(eq(pullRequests.repo, reviews.repo), eq(pullRequests.pr, reviews.pr)),
    )
    .where(
      and(
        inArray(reviews.repo, repos),
        fromGithub,
        or(
          isNull(pullRequests.pr),
          and(
            isNull(pullRequests.mergedAt),
            lt(pullRequests.readAt, new Date(Date.now() - REREAD_MS)),
          ),
        ),
      ),
    );
  const batches = repos.flatMap((repo) => {
    const prs = due.filter((d) => d.repo === repo);
    return Array.from({ length: Math.ceil(prs.length / BATCH) }, (_, i) => ({
      repo,
      prs: prs.slice(i * BATCH, (i + 1) * BATCH),
    }));
  });
  const missing = await Promise.all(
    batches.map(async ({ repo, prs }) => {
      try {
        return await readBatch(
          repo,
          prs.map((p) => p.pr),
        );
      } catch (error) {
        console.warn("Could not read pull requests for the analytics", {
          repository: repo,
          count: prs.length,
          error,
        });
        return prs.length;
      }
    }),
  );
  return missing.reduce((sum, n) => sum + n, 0);
}
