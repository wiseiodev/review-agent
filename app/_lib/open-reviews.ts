import { randomUUID } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";
import { type OpenPull, openPulls } from "../../agent/lib/github";
import { errorFields, logLine } from "../../agent/lib/log";
import { headTaken } from "../../agent/lib/publish";
import {
  headReviewed,
  OPEN_REVIEW_ACTION,
  type Skip,
} from "../../agent/lib/settings";

/** Why a repository's settings start no review, for the Settings page. */
export const NOT_STARTED: Record<Skip, string> = {
  off: "Reviews are off for this repository, so no review can start.",
  paused: "Reviews are paused for this repository, so no review can start.",
  budget:
    "This month's review budget for this repository is spent, so no review can start.",
  limit: "This repository's review limit stops new reviews.",
};

/**
 * The repository's open PRs whose head has no review: no running or completed
 * review with a check run, as `headReviewed` counts them, no queued check run
 * of a review that waits to start, and no check that a clean CLI review
 * concluded (`headTaken`). A failed review does not count, so the action can
 * start it again. GitHub keeps a check run per commit, so a queued run also
 * leaves out another PR with the same head, until that review starts.
 */
export async function unreviewedPulls(repo: string): Promise<OpenPull[]> {
  const pulls = await openPulls(repo);
  const waitingForReview = await Promise.all(
    pulls.map(
      async ({ number, head }) =>
        !(await headReviewed(repo, number, head.sha)) &&
        !(await headTaken(repo, head.sha)),
    ),
  );
  return pulls.filter((_, i) => waitingForReview[i]);
}

/**
 * Sends the PR to the GitHub channel as a `pull_request` delivery, so the
 * review takes the path of a webhook: its settings check, a fresh session, its
 * context blocks, and its check. The App's own comment cannot start a review,
 * because Eve drops bot comments. Vercel Connect's verifier accepts a Vercel
 * OIDC token of this project and environment, so the request needs no other
 * credential. The channel answers with what became of the request.
 */
async function deliver(
  origin: string,
  token: string,
  sender: string,
  pull: OpenPull,
): Promise<string> {
  const response = await fetch(`${origin}/eve/v1/github`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": "pull_request",
    },
    body: JSON.stringify({
      action: OPEN_REVIEW_ACTION,
      pull_request: pull,
      repository: pull.base.repo,
      sender: { login: sender, type: "User" },
    }),
  });
  if (!response.ok) {
    throw new Error(`The GitHub channel returned ${response.status}.`);
  }
  return ((await response.json()) as { review: string }).review;
}

/**
 * Starts one review of each open PR whose head has no review. The channel
 * owns each head's queued check, so a request that it cannot send leaves no
 * check behind. Returns the PRs whose reviews the channel sent and the count
 * of requests that it could not send. A head that another use of the action
 * took counts as neither.
 */
export async function startReviews(
  repo: string,
  sender: string,
  origin: string,
): Promise<{ started: number[]; failed: number }> {
  const pulls = await unreviewedPulls(repo);
  const token = await getVercelOidcToken();
  const started: number[] = [];
  let failed = 0;
  for (const pull of pulls) {
    const review = await deliver(origin, token, sender, pull).catch(
      (error: unknown) => {
        logLine("warn", "admin.review_unstarted", {
          repository: repo,
          pullRequest: pull.number,
          headSha: pull.head.sha,
          ...errorFields(error),
        });
        return "unstarted";
      },
    );
    if (review === "started") started.push(pull.number);
    else if (review !== "taken") failed++;
  }
  return { started, failed };
}
