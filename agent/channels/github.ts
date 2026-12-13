import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ChannelFrom,
  defineChannel,
  type MessageContent,
} from "eve/channels";
import {
  defaultGitHubAuth,
  type GitHubChannel,
  type GitHubChannelState,
  type GitHubRepositoryRef,
  githubChannel,
} from "eve/channels/github";
import { defineState, type SessionContext } from "eve/context";
import { call } from "eve/events";
import { SessionNotActiveError } from "eve/sessions";
import { toolResultFrom } from "eve/tools";
import { linkCliReviews } from "../lib/cli-reviews";
import type { Db, Transaction } from "../lib/db/client";
import {
  concludeInOrder,
  dismissFindings,
  inOrder,
  recordRequest,
  runningHead,
} from "../lib/db/reviews";
import {
  BOT_NAME,
  canWrite,
  githubApi,
  githubCredentials,
  namesAgent,
  repoPermission,
  withGitHubTarget,
} from "../lib/github";
import { errorFields, logLine, recordTarget, turnLog } from "../lib/log";
import {
  CHECK_NAME,
  concludeFromCli,
  concludeHead,
  DISMISS_COMMAND,
  finishCheck,
  headTaken,
  markReviewSent,
  noResult,
  postNotReviewed,
  prThreads,
  queueCheck,
  reserveCheck,
  resolveThreads,
  unreviewed,
  updateChecks,
  waiting,
} from "../lib/publish";
import { conflictNote } from "../lib/report";
import { endEarlierVm } from "../lib/sandbox";
import {
  gateFor,
  headReviewed,
  OPEN_REVIEW_ACTION,
  pullRequestTriggers,
  reviewCount,
  unreviewedReason,
  withReviewLimit,
} from "../lib/settings";
import { GITHUB_CONTEXT_END, pushDelivery, reviewTarget } from "../lib/target";
import { environment } from "../sandbox";
import checkoutPr from "../tools/checkout_pr";
import resolveThreadTool from "../tools/resolve_thread";
import submitReview from "../tools/submit_review";

// Gives the turn line the PR that this GitHub turn reviewed. Eve seeds the
// head SHA from the webhook and sets checkoutPath only when its checkout
// succeeds, so the line names a head only after a checkout. A checkout_pr call
// in the turn already recorded the head that the turn reviewed last, after a
// push joined the turn, so that head stays. A failed write skips these fields
// and never stops the turn.
function recordGitHubTarget(state: GitHubChannelState, ctx: SessionContext) {
  try {
    if (turnLog.get().turn.headSha) return;
    recordTarget({
      repository: `${state.owner}/${state.repo}`,
      pullRequest: state.pullRequestNumber,
      headSha: state.checkoutPath ? state.headSha : null,
    });
  } catch {
    logLine("warn", "turn.target_unrecorded", { sessionId: ctx.session.id });
  }
}

// Starts a turn. GITHUB_CONTEXT_END ends the delivery's context, so the route
// and memory read the PR from the channel's context and never from a comment.
function dispatch(ctx: Parameters<typeof defaultGitHubAuth>[0]) {
  return { auth: defaultGitHubAuth(ctx), context: [GITHUB_CONTEXT_END] };
}

// The reason that the head gets no review, on its check, which passes so a
// required check never waits for a review that will not run. A failed post is
// logged. Returns whether the head got the check: a head whose newest run is a
// CLI review's check keeps that check. The delivery chose the reason before it
// took the PR's locks, so a head that a review blocks under them keeps that
// block. The send lock and then the head's lock order the write with a
// delivery's queued run or CLI review's check, also one of another PR with the
// head. The result lock, last on the same connection, orders it with a review's
// conclusion and a gate change. When a lock is missing, the reason posts.
async function postUnreviewed(
  repository: string,
  pullRequest: number,
  headSha: string,
  reason: Parameters<typeof unreviewed>[0],
  limit: number | null,
) {
  try {
    return await inOrder(
      repository,
      pullRequest,
      (sendDb, sendLocked) =>
        concludeInOrder(
          repository,
          pullRequest,
          (db, locked) =>
            postNotReviewed(
              repository,
              headSha,
              unreviewed(reason, limit),
              sendLocked && locked ? db : undefined,
            ),
          sendDb,
        ),
      headSha,
    );
  } catch (error) {
    logLine("warn", "github.check_unstarted", {
      repository,
      pullRequest,
      headSha,
      ...errorFields(error),
    });
    return false;
  }
}

/**
 * The reason of a reply that dismisses its thread's finding: a comment that
 * starts with `@<app slug> dismiss` and then gives the reason. An empty
 * string means the reason is missing. Null means the comment is not a
 * dismissal.
 */
export function dismissal(body: string): string | null {
  const match = new RegExp(
    `^\\s*@${BOT_NAME}\\s+dismiss(?![A-Za-z0-9_-])[\\s:—–-]*`,
    "iu",
  ).exec(body);
  return match ? body.slice(match[0].length).trim().slice(0, 2000) : null;
}

// Resolves one review thread when the agent opened it. Returns whether it
// resolved the thread, or null when the resolve failed.
const resolveThread = (repository: string, pr: number, rootCommentId: number) =>
  resolveThreads(repository, pr, [rootCommentId]).then(
    (ids) => ids.length > 0,
    () => null,
  );

/**
 * Dismisses the finding that a review thread shows, from a reply that names the
 * agent by a person with write access to the repository, concludes its checks
 * again without a new review, and resolves the thread when the agent opened it.
 * A repeated dismissal resolves the thread that an earlier one could not.
 * Returns the answer for the thread, the number of checks it updated, or null
 * when it dismissed nothing, and whether it resolved the thread, or null when
 * the resolve failed.
 */
export async function dismissInThread(
  repository: string,
  pullRequest: number,
  rootCommentId: number,
  sender: string,
  reason: string,
  comment: string | undefined,
): Promise<{
  answer: string;
  checks: number | null;
  resolved: boolean | null;
}> {
  if (!reason) {
    return {
      answer: `Give the reason after the command: \`${DISMISS_COMMAND}\`.`,
      checks: null,
      resolved: false,
    };
  }
  // A dismissal needs write access to the repository, as in the admin. A person
  // who can comment but not write gets no dismissal.
  const permission = await repoPermission(repository, sender).catch(() => null);
  if (permission === null || !canWrite(permission)) {
    return {
      answer:
        permission === null
          ? "I could not read your access to this repository on GitHub. Reply again to retry."
          : `Only a person with write access to ${repository} can dismiss a finding.`,
      checks: null,
      resolved: false,
    };
  }
  const reviewIds = await dismissFindings(
    { repo: repository, pr: pullRequest, commentId: rootCommentId },
    sender,
    reason,
    comment,
  );
  if (!reviewIds?.length) {
    return {
      answer:
        "This thread has no open finding to dismiss. It is not a finding's thread, or the finding is already dismissed.",
      checks: null,
      resolved: reviewIds
        ? await resolveThread(repository, pullRequest, rootCommentId)
        : false,
    };
  }
  // The dismissal holds even when no check can be updated or the thread
  // cannot be resolved.
  const { updated, failed } = await updateChecks(reviewIds).catch(() => ({
    updated: [],
    failed: reviewIds.length,
  }));
  const resolved = await resolveThread(repository, pullRequest, rootCommentId);
  const heads = updated.map(
    (c) => `\`${c.headSha.slice(0, 7)}\` concludes \`${c.conclusion}\``,
  );
  const lines = [`Dismissed by @${sender}: ${reason}`, ""];
  if (heads.length > 0) {
    lines.push(`The \`${CHECK_NAME}\` check on ${heads.join(", and on ")}.`);
  } else if (failed === 0) {
    lines.push(
      "No check changed: no reviewed head with a check run shows this finding.",
    );
  }
  if (failed > 0) {
    lines.push(
      "A check could not be updated. The next review of its head updates it.",
    );
  }
  lines.push("A later review that repeats this defect keeps the dismissal.");
  return { answer: lines.join("\n"), checks: updated.length, resolved };
}

// The report that submit_review returned in a turn, for the reply post.
const turnReport = defineState("review-agent.report", () => ({
  turnId: "",
  report: "",
}));

// GitHub's comment body limit, in characters.
const GITHUB_COMMENT_LIMIT = 65_536;

function savedReport(turnId: string): string | null {
  try {
    const saved = turnReport.get();
    return saved.turnId === turnId && saved.report ? saved.report : null;
  } catch {
    return null;
  }
}

// The session operations of the current webhook delivery, which Eve gives the
// route and not the hooks.
const deliveryFrom = new AsyncLocalStorage<ChannelFrom<GitHubChannelState>>();

// The head that the current delivery's push replaced (GitHub's `before`), or
// null. Eve gives the hooks only the `pull_request` object. A review of that
// head can still wait or run, also when its request was not recorded.
const replacedHead = new AsyncLocalStorage<string | null>();

// Runs an operation on a session, or returns null when the address has no
// active session.
const ifActive = <T>(operation: Promise<T>) =>
  operation.catch((error: unknown) => {
    if (SessionNotActiveError.is(error)) return null;
    throw error;
  });

/**
 * Ends the sessions of a closed PR: the PR's session and the session of each of
 * its review threads. When a session ends, Eve deletes its sandbox and the
 * sandbox's snapshots, so a finished PR keeps no snapshot. The addresses are
 * Eve's GitHub continuation tokens. A reopened PR or a later comment starts a
 * new session with a new sandbox, and the earlier reviews come from the review
 * records. The read of the threads and each end get one retry, because no later
 * event ends these sessions. Returns the number of sessions that ended, or null
 * when the read or an end failed twice.
 */
export async function endPullRequestSessions(
  from: ChannelFrom<GitHubChannelState>,
  repository: Pick<GitHubRepositoryRef, "fullName" | "id">,
  pullRequest: number,
  threads: typeof prThreads = prThreads,
): Promise<number | null> {
  const retried = <T>(call: () => Promise<T>) => call().catch(call);
  const address = `repo:${repository.id}:pull:${pullRequest}`;
  const roots = await retried(() =>
    threads(repository.fullName, pullRequest),
  ).then(
    (t) => [...t.keys()],
    () => null,
  );
  const results = await Promise.allSettled(
    [
      address,
      ...(roots ?? []).map((id) => `${address}:review-comment:${id}`),
    ].map((a) =>
      retried(() =>
        ifActive(from(a).end({ reason: "The pull request closed." })),
      ),
    ),
  );
  if (roots === null || results.some((r) => r.status === "rejected")) {
    return null;
  }
  return results.filter((r) => r.status === "fulfilled" && r.value !== null)
    .length;
}

// The agent reviews the PRs of the repositories that the admin enrolled, and
// each repository's settings decide which PR events start a review. A comment
// starts a turn only when it names the agent: on the timeline, a review of the
// current head, and in a review thread, an answer in that thread. Eve gives
// each review thread its own session. Each PR event and each comment that Eve
// passes to these hooks is logged with whether it started a turn, and the
// setting that stopped it. Eve drops bot comments before onComment runs.
const channel = githubChannel({
  botName: BOT_NAME,
  api: githubApi,
  credentials: githubCredentials,
  // An event during a review waits for it, so its turn starts from fresh
  // context (freshTurns) instead of joining the running review.
  turnPolicy: "queue",
  async onPullRequest(ctx, pullRequest) {
    const repository = ctx.repository.fullName;
    // What the link compared the head as, null when it failed or found
    // nothing, and undefined for an event that changes no head or base.
    const compared = ["opened", "reopened", "synchronize", "edited"].includes(
      pullRequest.action,
    )
      ? await linkCliReviews(repository, pullRequest.pullRequestNumber).catch(
          () => {
            logLine("warn", "cli.pr_link_failed", {
              repository,
              pullRequest: pullRequest.pullRequestNumber,
            });
            return null;
          },
        )
      : undefined;
    const from = deliveryFrom.getStore();
    const sessionsEnded =
      pullRequest.action === "closed" && from
        ? await endPullRequestSessions(
            from,
            ctx.repository,
            pullRequest.pullRequestNumber,
          )
        : undefined;
    const settings = await gateFor(repository);
    const gate =
      settings &&
      (await withReviewLimit(
        settings,
        pullRequest.action,
        pullRequest.raw,
        () => reviewCount(repository, pullRequest.pullRequestNumber),
      ));
    // Under run_checks, a label starts no second review of a head, and a label
    // or a draft marked ready that a setting stops keeps the head's earlier
    // check. A failed read starts the review, as a failed settings read does.
    // At the PR review limit, a push back to a reviewed head keeps that
    // review's check too, so a passing limit check never hides it.
    const reviewed =
      ((gate?.policy === "run_checks" &&
        (pullRequest.action === "labeled" ||
          pullRequest.action === "ready_for_review")) ||
        gate?.skip === "limit") &&
      pullRequest.headSha !== null &&
      (await headReviewed(
        repository,
        pullRequest.pullRequestNumber,
        pullRequest.headSha,
      ).catch(() => false));
    const dispatched =
      gate !== null &&
      gate.skip === null &&
      pullRequestTriggers(
        gate.policy,
        pullRequest.action,
        pullRequest.raw,
        reviewed,
      );
    // A clean CLI review of the head's tree and base concludes the head, so
    // the PR review that would repeat it does not start. The admin's
    // request is a person's request for a PR review, as a comment is, so a CLI
    // review does not answer it.
    const cliReview =
      dispatched &&
      pullRequest.headSha &&
      pullRequest.action !== OPEN_REVIEW_ACTION
        ? await concludeFromCli(
            repository,
            pullRequest.pullRequestNumber,
            pullRequest.headSha,
            compared,
            replacedHead.getStore() ?? null,
          )
        : null;
    const unreviewed =
      gate && !dispatched && pullRequest.headSha
        ? unreviewedReason(gate, pullRequest.action, pullRequest.raw, reviewed)
        : null;
    const posted =
      unreviewed && pullRequest.headSha
        ? await postUnreviewed(
            repository,
            pullRequest.pullRequestNumber,
            pullRequest.headSha,
            unreviewed,
            gate?.prReviewLimit ?? null,
          )
        : false;
    logLine("info", "github.pull_request", {
      repository,
      pullRequest: pullRequest.pullRequestNumber,
      action: pullRequest.action,
      headSha: pullRequest.headSha,
      deliveryId: ctx.delivery.id,
      dispatched: dispatched && !cliReview,
      skipped: gate?.skip ?? null,
      unreviewed: posted ? unreviewed : null,
      cliReview,
      sessionsEnded,
    });
    return dispatched && !cliReview ? dispatch(ctx) : null;
  },
  async onComment(ctx, comment) {
    const reason =
      ctx.conversation.kind === "review_thread"
        ? dismissal(comment.body)
        : null;
    const gate =
      reason !== null || namesAgent(comment.body)
        ? await gateFor(ctx.repository.fullName)
        : null;
    if (
      reason !== null &&
      gate !== null &&
      ctx.conversation.pullRequestNumber !== null
    ) {
      // A dismissal starts no turn. Its answer posts in the thread.
      const repository = ctx.repository.fullName;
      const pullRequest = ctx.conversation.pullRequestNumber;
      const rootCommentId =
        (comment.raw.in_reply_to_id as number | null | undefined) ?? comment.id;
      const result = await dismissInThread(
        repository,
        pullRequest,
        rootCommentId,
        ctx.sender.login,
        reason,
        comment.htmlUrl,
      ).catch((error: unknown) => {
        console.warn("Could not dismiss the finding", { repository, error });
        return {
          answer:
            "I could not dismiss this finding, because the review records could not be written. Reply again to retry.",
          checks: null,
          resolved: false,
        };
      });
      const answered = await ctx.thread.post(result.answer).then(
        () => true,
        () => false,
      );
      logLine("info", "github.finding_dismissed", {
        repository,
        pullRequest,
        commentId: rootCommentId,
        sender: ctx.sender.login,
        deliveryId: ctx.delivery.id,
        checks: result.checks,
        resolved: result.resolved,
        answered,
      });
      return null;
    }
    const dispatched = gate !== null && gate.skip === null;
    logLine("info", "github.comment", {
      repository: ctx.repository.fullName,
      pullRequest: ctx.conversation.pullRequestNumber,
      issue: ctx.conversation.issueNumber,
      commentId: comment.id,
      sender: ctx.sender.login,
      deliveryId: ctx.delivery.id,
      dispatched,
      skipped: gate?.skip ?? null,
    });
    return dispatched ? dispatch(ctx) : null;
  },
  events: {
    // Replaces Eve's failure comment. A review posts no PR comment: its check
    // run ends as "No review result (failed)", and the logs keep the failure. A
    // reply in a review thread asked something, so its thread gets a short
    // note. A channel handler runs before the hooks, so agent/hooks/turn-log.ts
    // sees the target when it writes the turn line.
    async "turn.settled"({ data }, ctx) {
      const { channel } = ctx;
      recordGitHubTarget(channel.state, ctx);
      if (
        data.outcome !== "failed" ||
        channel.state.conversationKind !== "review_thread"
      ) {
        return;
      }
      await channel.thread.post(
        `I hit an error while answering this reply. Reply again with \`@${BOT_NAME}\` to retry.`,
      );
    },
    async "session.ended"({ data }, { channel }) {
      if (
        data.outcome !== "failed" ||
        channel.state.conversationKind !== "review_thread"
      ) {
        return;
      }
      await channel.thread.post(
        `This thread's session could not recover from an error. Reply again with \`@${BOT_NAME}\` to start a new one.`,
      );
    },
    // Keeps the turn's review report: the submit_review report, or the
    // conflict note when a checkout finds that the head conflicts with its
    // base. A clean checkout clears an earlier note in the turn. In a review
    // thread, resolve_thread resolves the thread, when the agent opened it.
    async "call.settled"(event, { channel, view }) {
      const settled = call(view, event.data.callId);
      if (toolResultFrom(settled, resolveThreadTool)) {
        const { owner, repo, pullRequestNumber, reviewThreadRootCommentId } =
          channel.state;
        if (
          channel.state.conversationKind !== "review_thread" ||
          pullRequestNumber === null ||
          reviewThreadRootCommentId === null
        ) {
          return;
        }
        const repository = `${owner}/${repo}`;
        const resolved = await resolveThread(
          repository,
          pullRequestNumber,
          reviewThreadRootCommentId,
        );
        logLine("info", "github.thread_resolved", {
          repository,
          pullRequest: pullRequestNumber,
          commentId: reviewThreadRootCommentId,
          resolved,
        });
        return;
      }
      const submitted = toolResultFrom(settled, submitReview);
      const checkout = toolResultFrom(settled, checkoutPr);
      let report: string;
      if (submitted) report = submitted.output.report;
      else if (checkout)
        report =
          checkout.output.conflicts.length > 0
            ? conflictNote(checkout.output)
            : "";
      else return;
      const turnId = event.scope?.turnId ?? "";
      try {
        turnReport.update(() => ({ turnId, report }));
      } catch {
        logLine("warn", "github.report_unsaved", { turnId });
      }
    },
    // Replaces Eve's reply post. A review posts no comment: its check run and
    // its PR review show the result or the conflict note
    // (agent/hooks/review-records.ts). Any other reply, such as an answer in a
    // review thread or a failure note, posts as Eve posts it.
    async "content.completed"({ data, scope }, { channel }) {
      const body = data.value;
      if (data.kind !== "text" || data.phase !== "reply") return;
      if (typeof body !== "string" || savedReport(scope?.turnId ?? "") !== null)
        return;
      for (let at = 0; at < body.length; at += GITHUB_COMMENT_LIMIT) {
        await channel.thread.post(body.slice(at, at + GITHUB_COMMENT_LIMIT));
      }
    },
  },
});

/**
 * Starts each turn on a PR from fresh context. The channel keeps one session
 * per PR, so every send first asks for a compaction, which drops the session's
 * model history (agent/lib/fresh-context.ts). The session keeps its state and
 * its sandbox. Both wait in the session's queue, which runs in order, behind a
 * running review. Eve's clear would cancel that review. A lock per PR keeps
 * each compaction directly before its send, so another webhook's message cannot
 * come between them. A new session has no history to drop. Under that lock and
 * then the head's lock, a review gets its queued check first (withQueuedCheck).
 * When the send fails, the head's latest review concludes again after the
 * locks, on a connection of its own, so the passed queued run keeps that
 * review's block (concludeHead). agent/instructions/earlier-reviews.ts adds the
 * PR's earlier reviews when the turn starts. The admin's request for a review
 * (`openReview`) sends only when its PR's head still has no review, and records
 * what became of it.
 */
export function freshTurns(
  from: ChannelFrom<GitHubChannelState>,
  lock: typeof inOrder = inOrder,
  openReview?: OpenReview,
): ChannelFrom<GitHubChannelState> {
  return (address) => {
    const source = from(address);
    return {
      ...source,
      async send(message, options) {
        const { owner, repo, pullRequestNumber, issueNumber } =
          options.state ?? {};
        const fresh = async () => {
          await ifActive(source.compact());
          return source.send(message, options);
        };
        const number = pullRequestNumber ?? issueNumber;
        if (number == null) return fresh();
        const target = queuedTarget(message, options);
        try {
          return await lock(
            `${owner}/${repo}`,
            number,
            (db) => withQueuedCheck(target, db, fresh, openReview),
            target?.head,
          );
        } catch (error) {
          if (target) await concludeHead(target.repo, target.head);
          throw error;
        }
      },
    };
  };
}

/**
 * What became of the admin's request for a review of an open PR: the channel
 * sent the review, the head has a review or a review that waits (`taken`), or
 * nothing was sent (`unstarted`), so the action can try again. freshTurns'
 * `openReview` is set only for such a request.
 */
interface OpenReview {
  outcome: "started" | "taken" | "unstarted";
}

/**
 * The PR and head of a review delivery, from the context blocks that
 * checkout_pr reads, or null. A reply in a review thread is not a review, and
 * a delivery whose blocks name no PR cannot check out a head.
 */
function queuedTarget(
  message: MessageContent,
  options: { context?: readonly string[]; state?: Partial<GitHubChannelState> },
) {
  if (options.state?.conversationKind === "review_thread") return null;
  const messages = (options.context ?? []).map((content) => ({
    role: "user" as const,
    content,
  }));
  const target = reviewTarget(messages, "channel:github");
  return target?.pr == null
    ? null
    : {
        repo: target.repo,
        pr: target.pr,
        head: target.head,
        // Eve's GitHub channel sends each event and comment as text.
        push:
          typeof message === "string" &&
          pushDelivery([...messages, { role: "user", content: message }]),
      };
}

/**
 * Posts a queued check on the head of a review that the channel accepts, and
 * then delivers the review. freshTurns runs it under the PR's lock and the
 * head's lock, so two deliveries for one head share one run, also when they are
 * two PRs' deliveries. The summary gives the reason that the review waits: the
 * PR's running review, or the start of the reviewer. The head is the one that
 * the delivery's context blocks name (queuedTarget), which checkout_pr checks
 * out, and the check run that checkout_pr starts takes over the queued run. A
 * delivery without a target gets no check. A re-review of a reviewed head gets
 * one too, and each later conclusion of that head's latest review also reaches
 * the queued run (hiddenRun in agent/lib/publish.ts). A failed compaction or
 * send passes the queued run, so a required check never waits for a turn that
 * will not run. A failed write is logged, and the review starts its check at
 * checkout, as before. `db` is the lock's transaction.
 *
 * The admin's request for a review sends only when it can reserve the head with
 * a queued run (`reserveCheck`), because that run stops a second request. So it
 * sends nothing for a head that has a review, a waiting review, or a clean CLI
 * review's check (`headTaken`), or when the context names no head or the write
 * fails. After the send, it renews the run and marks it as sent, as does each
 * delivery that shares a queued run. When that mark fails, the review still
 * runs, and a later request can start a second one after 5 minutes. GitHub
 * keeps a check run per commit, so a queued run takes the head for every PR
 * that shares it. Eve ignores the result of a GitHub delivery's send.
 *
 * Each sent review records its request (recordRequest): the PR, the head, and
 * whether a push started it. The run cannot show which PR sent a review, and
 * the skip of a superseded push reads the record (supersedingHead).
 */
async function withQueuedCheck<T>(
  target: ReturnType<typeof queuedTarget>,
  db: Transaction | Db,
  deliver: () => Promise<T>,
  openReview?: OpenReview,
): Promise<T> {
  const notSent = undefined as T;
  if (!target) return openReview ? notSent : deliver();
  const { repo, pr, head } = target;
  if (
    openReview &&
    ((await headReviewed(repo, pr, head, db)) || (await headTaken(repo, head)))
  ) {
    openReview.outcome = "taken";
    return notSent;
  }
  const fields = { repository: repo, pullRequest: pr, headSha: head };
  // A savepoint keeps a failed read from ending the locks' transaction.
  const running = await db
    .transaction((tx) => runningHead(repo, pr, tx))
    .catch(() => null);
  const post = openReview ? reserveCheck : queueCheck;
  const run = await post(repo, head, waiting(running)).catch(
    (error: unknown) => {
      logLine("warn", "github.check_unstarted", {
        ...fields,
        ...errorFields(error),
      });
      return null;
    },
  );
  if (openReview && run === null) return notSent;
  try {
    const session = await deliver();
    if (openReview) openReview.outcome = "started";
    await recordRequest(db, {
      repo,
      pr,
      headSha: head,
      push: target.push,
    }).catch((error: unknown) =>
      logLine("warn", "github.request_unrecorded", {
        ...fields,
        ...errorFields(error),
      }),
    );
    // A run that an ordinary delivery posted is new and has no unsent mark.
    if (openReview || run === null) {
      await markReviewSent(repo, head).catch((error: unknown) =>
        logLine("warn", "github.check_unfinished", {
          ...fields,
          ...errorFields(error),
        }),
      );
    }
    return session;
  } catch (error) {
    if (run !== null) {
      await finishCheck(repo, run, noResult("unstarted")).catch(
        (unfinished: unknown) =>
          logLine("warn", "github.check_unfinished", {
            ...fields,
            ...errorFields(unfinished),
          }),
      );
    }
    throw error;
  }
}

/**
 * The repository and the action that a webhook delivery names, and the head
 * that its push replaced, read from its body as Eve reads it: JSON, or a form
 * body's `payload` field. The repository is null when the body names none,
 * such as a ping, or is not JSON. Eve drops such a delivery.
 */
async function deliveryFields(
  request: Request,
): Promise<{ repo: string | null; action: unknown; before: string | null }> {
  try {
    const body = await request.clone().text();
    const json = request.headers
      .get("content-type")
      ?.includes("application/x-www-form-urlencoded")
      ? (new URLSearchParams(body).get("payload") ?? "")
      : body;
    const { repository, action, before } = JSON.parse(json) as {
      repository?: { full_name?: unknown };
      action?: unknown;
      before?: unknown;
    };
    return {
      repo:
        typeof repository?.full_name === "string" ? repository.full_name : null,
      action,
      before:
        typeof before === "string" && /^[0-9a-f]{40}$/.test(before)
          ? before
          : null,
    };
  } catch {
    return { repo: null, action: null, before: null };
  }
}

type Adapter = Record<string, unknown>;
type Handler = (...args: unknown[]) => Promise<void>;

// Eve gives a session's sandbox only to the event handlers that a channel
// defines, so each step around Eve's own turn.started handler is one.
const turnStartStep = (run: (ctx: SessionContext) => Promise<void>) =>
  (
    defineChannel({
      routes: [],
      events: { "turn.started": (_event, ctx) => run(ctx) },
    }) as { adapter?: Adapter }
  ).adapter?.["turn.started"] as Handler;

const stopEarlierVm = turnStartStep(endEarlierVm);

const clearFirewall = turnStartStep(async (ctx) => {
  const sandbox = await ctx.getSandbox(environment);
  await sandbox.setNetworkPolicy("allow-all");
});

/**
 * Eve's checkout puts a GitHub token in the sandbox's firewall. So a VM that an
 * earlier turn or a crashed attempt left running stops first, with each PR
 * process in it. When the stop fails twice, Eve's checkout does not
 * run. Then checkout_pr stops the VM itself, or the review ends without a
 * result.
 */
function afterEarlierVm(checkout: Handler): Handler {
  return async (...args) => {
    try {
      await stopEarlierVm(...args).catch(() => stopEarlierVm(...args));
    } catch {
      const { state } = args[1] as { state: GitHubChannelState };
      logLine("warn", "github.checkout_skipped", {
        repository: `${state.owner}/${state.repo}`,
        pullRequest: state.pullRequestNumber,
        headSha: state.headSha,
      });
      return;
    }
    await checkout(...args);
  };
}

/**
 * Removes the token that Eve's checkout leaves in the sandbox's firewall before
 * the first model step, so no command of the turn runs with it. The firewall
 * keeps its policy after a stop and a resume, so this also runs when Eve finds
 * the head and skips its checkout, and when the checkout fails, which Eve logs.
 * An error here cannot stop the turn, so a second failure is logged, and the
 * turn runs with a token that can only read the repository's contents.
 */
function thenClearFirewall(checkout: Handler): Handler {
  return async (...args) => {
    await checkout(...args);
    await clearFirewall(...args)
      .catch(() => clearFirewall(...args))
      .catch((error: unknown) => {
        const { state } = args[1] as { state: GitHubChannelState };
        logLine("warn", "github.firewall_uncleared", {
          repository: `${state.owner}/${state.repo}`,
          pullRequest: state.pullRequestNumber,
          ...errorFields(error),
        });
      });
  };
}

/**
 * Runs each event handler of the channel's adapter with the session's
 * repository as the target of Eve's GitHub calls, such as the checkout at turn
 * start. Eve calls each handler with the event and a context whose `state` is
 * the session's channel state. Eve does not type `adapter` on a channel, so
 * this reads it as a record.
 */
function targetedAdapter(adapter: Adapter): Adapter {
  return Object.fromEntries(
    Object.entries(adapter).map(([key, value]) => {
      if (typeof value !== "function") return [key, value];
      const run =
        key === "turn.started"
          ? thenClearFirewall(afterEarlierVm(value as Handler))
          : value;
      const handler = (...args: unknown[]) => {
        const state = (args[1] as { state?: Partial<GitHubChannelState> })
          ?.state;
        return state?.owner && state.repo
          ? withGitHubTarget(`${state.owner}/${state.repo}`, () => run(...args))
          : run(...args);
      };
      return [key, handler];
    }),
  );
}

// The built-in webhook route, with each delivery sent through freshTurns. Each
// delivery and each event handler runs with its repository as the target of the
// channel's GitHub calls, so they use that repository's token. The hooks get
// the delivery's session operations after Eve verifies it. Eve answers a
// webhook before it dispatches the turn, so the admin's request for a review
// waits for the dispatch and answers with its outcome.
const routed = {
  ...channel,
  routes: channel.routes.map((route) =>
    route.transport === "websocket"
      ? route
      : {
          ...route,
          handler: async (request, args) => {
            const { repo, action, before } = await deliveryFields(request);
            const openReview: OpenReview | undefined =
              action === OPEN_REVIEW_ACTION
                ? { outcome: "unstarted" }
                : undefined;
            const dispatches: Promise<unknown>[] = [];
            const deliver = () =>
              replacedHead.run(before, () =>
                deliveryFrom.run(args.from, () =>
                  route.handler(request, {
                    ...args,
                    from: freshTurns(args.from, inOrder, openReview),
                    waitUntil: openReview
                      ? (promise) => void dispatches.push(promise)
                      : args.waitUntil,
                  }),
                ),
              );
            const response = await (repo
              ? withGitHubTarget(repo, deliver)
              : deliver());
            if (!openReview || !response.ok) return response;
            await Promise.all(dispatches);
            return Response.json({ review: openReview.outcome });
          },
        },
  ),
} satisfies GitHubChannel;

export default {
  ...routed,
  adapter: targetedAdapter((channel as { adapter?: Adapter }).adapter ?? {}),
};
