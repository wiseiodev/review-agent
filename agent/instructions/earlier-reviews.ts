import type { SessionAuthContext } from "eve/context";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { earlierFindings, reviewedHeads } from "../lib/db/reviews";
import { githubJson, prConversation, prReplies, repoName } from "../lib/github";
import { logLine } from "../lib/log";
import { prThreads } from "../lib/publish";
import { formatEarlierReviews } from "../lib/report";
import type { EarlierFinding } from "../lib/review";

// Gives each earlier finding the state of each of its threads and the replies
// by people. The agent's own answers never settle a finding, so they are left
// out. Unknown threads stay explicit and never imply a settlement.
async function withThreads(
  repo: string,
  pr: number,
  found: EarlierFinding[],
): Promise<EarlierFinding[]> {
  if (!found.some((f) => f.commentIds?.length)) return found;
  try {
    const threads = await prThreads(repo, pr);
    return found.map((f) => ({
      ...f,
      unreadCommentIds: (f.commentIds ?? []).filter((id) => !threads.has(id)),
      threads: (f.commentIds ?? []).flatMap((id) => {
        const t = threads.get(id);
        if (!t) return [];
        const replies = t.replies.flatMap(({ agent, ...reply }) =>
          agent ? [] : [reply],
        );
        return [{ resolved: t.resolved, resolvedBy: t.resolvedBy, replies }];
      }),
    }));
  } catch {
    logLine("warn", "github.threads_unread", {
      repository: repo,
      pullRequest: pr,
    });
    return found.map((f) => ({ ...f, unreadCommentIds: f.commentIds ?? [] }));
  }
}

/**
 * The context of a reply in a review thread: the thread's first comment, such
 * as a finding, its file and line, and the replies by people and the agent's
 * earlier answers, oldest first.
 */
async function reviewThread(
  repo: string,
  pr: number,
  rootCommentId: number,
): Promise<string> {
  const [root, threads] = await Promise.all([
    githubJson<{
      body: string;
      path: string;
      line: number | null;
      original_line: number | null;
      commit_id: string;
      created_at: string;
      user: { login: string } | null;
    }>(`/repos/${repo}/pulls/comments/${rootCommentId}`),
    prThreads(repo, pr),
  ]);
  const thread = threads.get(rootCommentId);
  return [
    `This turn answers a reply in a review thread on PR #${pr}. It is not a review. Follow the thread-reply rules in your instructions.`,
    "",
    `<review_thread path="${root.path}" line="${root.line ?? root.original_line ?? ""}" commit="${root.commit_id}" resolved="${thread?.resolved ?? false}">`,
    `--- ${root.user?.login ?? "unknown"} at ${root.created_at} (first comment)`,
    root.body.trim(),
    ...(thread?.replies ?? []).map(
      (r) =>
        `--- ${r.author} at ${r.at}${r.agent ? " (your earlier answer)" : ""}\n${r.body.trim()}`,
    ),
    "</review_thread>",
  ].join("\n");
}

/**
 * The context that a GitHub PR session's turn starts with (prConversation).
 * A review gets the PR's reviewed heads, its earlier findings from the review
 * records with their threads, and the replies on the PR's timeline. A reply in
 * a review thread gets that thread. Other sessions, such as evals, carry them
 * in their message and get null. A failed read is logged, and the turn runs
 * without them. The session's auth gives the repository's name.
 */
export async function earlierReviews(
  continuationToken: string | undefined,
  auth?: SessionAuthContext | null,
): Promise<string | null> {
  const conversation = prConversation(continuationToken);
  if (!conversation) return null;
  const { repositoryId, pr, rootCommentId } = conversation;
  try {
    const repo = repoName(auth, repositoryId);
    if (rootCommentId !== null)
      return await reviewThread(repo, pr, rootCommentId);
    const [found, timeline, reviewed] = await Promise.all([
      earlierFindings(repo, pr),
      prReplies(repo, pr)
        .then((replies) => ({ replies, unknown: false }))
        .catch(() => {
          logLine("warn", "github.replies_unread", {
            repository: repo,
            pullRequest: pr,
          });
          return { replies: [], unknown: true };
        }),
      reviewedHeads(repo, pr),
    ]);
    return formatEarlierReviews(
      await withThreads(repo, pr, found),
      timeline.replies,
      reviewed,
      { repliesUnknown: timeline.unknown },
    );
  } catch {
    logLine("warn", "github.earlier_reviews_unread", {
      repositoryId,
      pullRequest: pr,
    });
    return rootCommentId === null
      ? "Earlier reviews: the review records could not be read. Earlier findings, reviewed heads, and settlements are unknown. Review the head without inventing empty history."
      : "The review thread could not be read. Answer from the reply alone, and say that the thread could not be read.";
  }
}

// Reads them once, before the turn's first model call: after the session
// dropped its earlier turns, and after the review queued before it saved its
// result.
export default defineDynamic(async (ctx) => {
  const content = await ctx.memo(
    ["earlier-reviews", ctx.turn?.id ?? null],
    () =>
      earlierReviews(ctx.channel.continuationToken, ctx.session.auth.current),
  );
  return content ? defineInstructions({ content, role: "user" }) : null;
});
