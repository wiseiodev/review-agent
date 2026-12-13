import { defineState } from "eve/context";
import { call } from "eve/events";
import { defineHook, type HookContext, type HookEvent } from "eve/hooks";
import { toolResultFrom } from "eve/tools";
import { cliReviewId } from "../lib/cli-reviews";
import type { Db, Transaction } from "../lib/db/client";
import {
  closingChecksOf,
  concludeInOrder,
  findingThreads,
  finishReview,
  fixedThreads,
  inOrder,
  type ReviewKey,
  saveResult,
  setConclusion,
  setFindingThreads,
  settleRequests,
  sinceLastReview,
  startReview,
} from "../lib/db/reviews";
import { DEFAULT_THREAD_LIMIT, type StageEvent } from "../lib/db/schema";
import { prConversation } from "../lib/github";
import { noteLinear } from "../lib/linear-issues";
import { errorFields, logLine } from "../lib/log";
import {
  advanceCheck,
  type CheckOutput,
  checkOutput,
  concludeHead,
  finishCheck,
  finishIncompleteReview,
  neutral,
  noResult,
  openThreads,
  postReview,
  prepareCheck,
  prThreads,
  resolveThreads,
  runFailed,
  startCheck,
  supersedingHead,
  unreviewed,
  updateChecks,
} from "../lib/publish";
import { turnRefusal } from "../lib/refusal";
import { conflictNote } from "../lib/report";
import type { ReviewResult } from "../lib/review";
import { route } from "../lib/route";
import { findingThreadLimit, turnReviews } from "../lib/settings";
import checkoutPr from "../tools/checkout_pr";
import startChecks from "../tools/start_checks";
import submitReview from "../tools/submit_review";

// The PR and head that a GitHub review turn posts to, and its check run.
interface Check {
  // 0 when the check run could not start.
  id: number;
  repo: string;
  pr: number;
  headSha: string;
  // The running stage. Queued and Preparing come before the run starts.
  stage: "reviewing" | "verifying" | "publishing";
}

// What a turn has shown before its review record exists, and what its check
// run ends with.
const turn = defineState("review-agent.turn", () => ({
  startedAt: "",
  model: "",
  generationIds: [] as string[],
  compacted: false,
  check: null as Check | null,
  // When the turn entered each stage. A GitHub review saves it.
  stages: [] as StageEvent[],
  result: null as ReviewResult | null,
  conflict: "",
  // The head whose PR review this turn posted, so a retried step posts none.
  posted: "",
  // The newer head whose review superseded this turn before it started.
  superseded: "",
}));

// Completes the turn's check run. A failed write is logged.
async function completeCheck(
  check: Check,
  output: CheckOutput,
): Promise<boolean> {
  if (check.id === 0) return false;
  try {
    await finishCheck(check.repo, check.id, output);
    return true;
  } catch (error) {
    logLine("warn", "github.check_unfinished", {
      repository: check.repo,
      pullRequest: check.pr,
      headSha: check.headSha,
      ...errorFields(error),
    });
    return false;
  }
}

// Starts a check run on the head that checkout_pr checked out, on a GitHub PR
// of an enrolled repository. The head's queued run, which the channel posted
// when it accepted the review, becomes this run. A push that joined the turn
// moves the review to its head, so the earlier head's check run ends as
// superseded.
async function startTurnCheck(
  ctx: HookContext,
  checkout: { repository: string; pullRequest: number; headSha: string },
  at: string,
) {
  const { repository: repo, pullRequest: pr, headSha } = checkout;
  if (
    ctx.channel.kind !== "channel:github" ||
    !(await turnReviews(repo, route.get()?.repository ?? null))
  ) {
    return;
  }
  const earlier = turn.get().check;
  if (earlier?.headSha === headSha) return;
  if (earlier) {
    await completeCheck(
      earlier,
      neutral(
        "Superseded",
        `A push moved this review to \`${headSha.slice(0, 7)}\`.`,
      ),
    );
  }
  const stage = "reviewing";
  // The PR review still posts. ID 0 marks that no check run exists.
  let started: Awaited<ReturnType<typeof startCheck>> = {
    id: 0,
    queuedAt: null,
  };
  try {
    started = await startCheck(repo, headSha);
  } catch (error) {
    logLine("warn", "github.check_unstarted", {
      repository: repo,
      pullRequest: pr,
      headSha,
      ...errorFields(error),
    });
  }
  const { id, queuedAt } = started;
  turn.update((t) => ({
    ...t,
    check: { id, repo, pr, headSha, stage },
    stages: [
      ...(earlier ? [] : queuedStage(queuedAt, t.stages)),
      ...t.stages,
      { stage, at },
    ],
  }));
}

// The wait before the turn, as the first stage. A queued run that started
// after this turn belongs to a later delivery for the head, so the review's
// queue time stays unknown.
function queuedStage(
  queuedAt: string | null,
  stages: StageEvent[],
): StageEvent[] {
  return queuedAt && Date.parse(queuedAt) <= Date.parse(stages[0]?.at ?? "")
    ? [{ stage: "queued", at: queuedAt }]
    : [];
}

// Shows Preparing when a review turn calls checkout_pr for a head that it has
// not started. A later call for the started head changes nothing, because the
// head's queued run then belongs to a review that waits behind this one.
async function prepareTurnCheck(ctx: HookContext, turnId: string) {
  const r = route.get();
  const conversation = prConversation(ctx.channel.continuationToken);
  if (
    !conversation ||
    conversation.rootCommentId !== null ||
    r?.turnId !== turnId ||
    !r.repository ||
    !r.headSha ||
    turn.get().check?.headSha === r.headSha
  ) {
    return;
  }
  await prepareCheck({
    repo: r.repository,
    pr: conversation.pr,
    headSha: r.headSha,
  });
}

// Moves the turn's check run to a later stage, once for each stage. Each stage
// writes only on the turn's run, which belongs to the head that it reviews, so
// an older head's work never moves a newer head's check.
async function advanceTurnCheck(stage: "verifying" | "publishing", at: string) {
  const { check } = turn.get();
  if (!check || check.stage === stage) return;
  turn.update((t) => ({
    ...t,
    check: { ...check, stage },
    stages: [...t.stages, { stage, at }],
  }));
  if (check.id !== 0) await advanceCheck(check, stage);
}

// The text of each closing check that a repeat still fails, by the finding's
// number, from the finding's first report. A repeat whose checks cannot be
// read keeps their numbers only.
async function failingTexts(key: ReviewKey, result: ReviewResult) {
  const texts = new Map<number, string[]>();
  await Promise.all(
    result.findings.map(async (f, i) => {
      if (!f.earlierFindingId || !f.failingChecks) return;
      const checks = await closingChecksOf(f.earlierFindingId, key).catch(
        () => null,
      );
      const failing = f.failingChecks.flatMap((n) => checks?.[n - 1] ?? []);
      if (failing.length === f.failingChecks.length) texts.set(i + 1, failing);
    }),
  );
  return texts;
}

// Posts the PR review with a thread for each new finding, up to the
// repository's thread limit, and each finding's reference from the review
// records. A finding whose defect already has an unresolved thread from an
// earlier review gets no new thread, and keeps that thread. A failed post is
// logged. A failed read of the review records, such as in a database outage
// that also stopped saveResult, or of the PR's threads, still posts the review,
// without references, under the default thread limit, and with a new thread for
// each finding whose earlier thread it cannot read.
async function postThreads(
  key: { sessionId: string; turnId: string },
  check: Check,
  result: ReviewResult,
) {
  if (turn.get().posted === result.headSha) return;
  const { repo, pr } = check;
  const target = { repository: repo, pullRequest: pr, headSha: result.headSha };
  const [saved, threadLimit, since, failing] = await Promise.all([
    findingThreads(key).catch(() => null),
    findingThreadLimit(repo).catch(() => DEFAULT_THREAD_LIMIT),
    sinceLastReview(key).catch(() => null),
    failingTexts(key, result),
  ]);
  try {
    const threads = saved?.some((f) => f.earlierThreads.length > 0)
      ? await prThreads(repo, pr).catch(() => {
          logLine("warn", "github.threads_unread", target);
          return new Map();
        })
      : new Map();
    const {
      reviewId,
      threads: posted,
      failed,
    } = await postReview({
      repo,
      pr,
      result,
      open: openThreads(saved ?? [], threads),
      refs: new Map(
        (saved ?? []).flatMap((f) =>
          f.position === null || f.ref === null ? [] : [[f.position, f.ref]],
        ),
      ),
      records: { since, failing },
      threadLimit,
    });
    turn.update((t) => ({ ...t, posted: result.headSha }));
    const links = (saved ?? []).flatMap((f) => {
      const commentId =
        f.position === null ? undefined : posted.get(f.position);
      return commentId === undefined ? [] : [{ id: f.id, commentId }];
    });
    const unlinked =
      saved === null
        ? posted.size
        : await setFindingThreads(key, reviewId, links).then(
            () => 0,
            () => links.length,
          );
    if (failed + unlinked > 0) {
      logLine("warn", "github.threads_unposted", {
        ...target,
        failed: failed + unlinked,
      });
    }
  } catch (error) {
    logLine("warn", "github.review_unposted", {
      ...target,
      ...errorFields(error),
    });
  }
}

// Resolves the agent's threads of each defect that the PR's reviews recorded
// as fixed, so the PR's rule that every thread is resolved needs no
// person. A failed read or write is logged, and the next review tries again.
async function resolveFixed(check: Check) {
  const { repo, pr, headSha } = check;
  const target = { repository: repo, pullRequest: pr, headSha };
  try {
    const threads = await fixedThreads(repo, pr);
    if (threads.length === 0) return;
    const resolved = await resolveThreads(repo, pr, threads);
    logLine("info", "github.fixed_threads_resolved", {
      ...target,
      threads: threads.length,
      resolved: resolved.length,
    });
  } catch (error) {
    logLine("warn", "github.fixed_threads_unresolved", {
      ...target,
      ...errorFields(error),
    });
  }
}

type Status = HookEvent<"turn.settled">["data"]["outcome"];

// A GitHub review that ends before checkout_pr starts its check run, such as
// at a model error in its first step, still concludes its head's check, so a
// required check never waits for it. The head's queued run, which the channel
// posted when it accepted the review, takes the conclusion. Then the head's
// latest review concludes again, so a re-review that fails keeps that review's
// block (concludeHead). The turn's route names the repository and the head
// that its delivery gave, and the channel starts a turn only for an enrolled
// repository, so no settings read can stop this check. A reply in a review
// thread is not a review.
async function concludeUncheckedReview(
  ctx: HookContext,
  turnId: string,
  status: Status,
) {
  const r = route.get();
  const conversation = prConversation(ctx.channel.continuationToken);
  if (
    !conversation ||
    conversation.rootCommentId !== null ||
    r?.turnId !== turnId ||
    !r.repository ||
    !r.headSha
  ) {
    return;
  }
  // startRequest already concluded the check.
  if (turn.get().superseded) return;
  const { repository: repo, headSha } = r;
  const { pr } = conversation;
  try {
    await inOrder(repo, pr, (db) =>
      passUnchecked(db, repo, pr, headSha, noResult(status)),
    );
  } catch (error) {
    logLine("warn", "github.check_unstarted", {
      repository: repo,
      headSha,
      ...errorFields(error),
    });
  }
  await concludeHead(repo, headSha);
}

// Passes the check of a head whose review ended before checkout_pr: the head's
// queued run takes the output. The caller holds the PR's send lock on `db`, so
// no delivery queues a run between the read of the head's runs and the write.
// The result lock comes second, on the same connection.
async function passUnchecked(
  db: Transaction | Db,
  repo: string,
  pr: number,
  headSha: string,
  output: CheckOutput,
) {
  await concludeInOrder(
    repo,
    pr,
    () => finishIncompleteReview(repo, headSha, output),
    db,
  );
}

// At a review's first model call, settles the channel's record of the requests
// that the turn takes (settleRequests), and cancels a push's review when a
// newer push to the PR waits for its own review, so the PR pays for one review
// of the newest head. The turn has not checked out its head, so it has no
// review record, and the PR review limit does not count it. The decision, the
// settle, and the head's passing check hold the PR's send lock, which each
// delivery holds while it sends and records its request (freshTurns). So a push
// back to this head cannot share the run that the skip completes. Then the
// head's latest review concludes again, as for any review that ends before
// checkout_pr. A review that runs is never cancelled, and neither is a review
// that a comment, a label, or the admin's request started. A failed read or
// write runs the review.
async function startRequest(ctx: HookContext, turnId: string) {
  const r = route.get();
  const conversation = prConversation(ctx.channel.continuationToken);
  if (
    !conversation ||
    conversation.rootCommentId !== null ||
    r?.turnId !== turnId ||
    !r.repository ||
    !r.headSha ||
    turn.get().check
  ) {
    return;
  }
  const { repository: repo, headSha } = r;
  const request = { repo, pr: conversation.pr, headSha, push: r.push };
  const newer = await inOrder(repo, conversation.pr, async (db, locked) => {
    const head =
      r.push && locked
        ? await supersedingHead(repo, conversation.pr, headSha, db).catch(
            () => null,
          )
        : null;
    await settleRequests(db, request).catch(() => undefined);
    if (head) {
      await passUnchecked(db, repo, conversation.pr, headSha, {
        ...unreviewed("superseded"),
        conclusion: "neutral",
      });
    }
    return head;
  }).catch(() => null);
  if (!newer) return;
  turn.update((t) => ({ ...t, superseded: newer }));
  logLine("info", "review.superseded", {
    sessionId: ctx.session.id,
    turnId,
    repository: repo,
    pullRequest: conversation.pr,
    headSha,
    newerHead: newer,
  });
  await concludeHead(repo, headSha);
  ctx.cancel();
}

async function finish(ctx: HookContext, turnId: string, status: Status) {
  if (cliReviewId(ctx)) return;
  const { generationIds, compacted, check, stages, result, conflict, model } =
    turn.get();
  let finished: Awaited<ReturnType<typeof finishReview>> = null;
  try {
    finished = await finishReview(
      { sessionId: ctx.session.id, turnId },
      status,
      generationIds,
      compacted,
      turnRefusal(turnId),
      check ? stages : null,
    );
  } finally {
    if (!check) {
      await concludeUncheckedReview(ctx, turnId, status);
    } else {
      // A result concludes under the repository's gate, from the review's
      // record with each finding's dismissal. When the record or the settings
      // cannot be read, the check shows the turn's result and passes.
      const gated =
        result && finished
          ? (await updateChecks([finished.id]).catch(() => null))?.updated
          : null;
      if (!gated?.length && check.id !== 0) {
        const output = result
          ? checkOutput(
              { ...result, repo: check.repo, pr: check.pr, reviewId: null },
              finished?.reviewerModel ?? model,
              finished?.costUsd ?? null,
              null,
            )
          : conflict
            ? neutral(
                "Not reviewed: the head conflicts with its base",
                conflict,
              )
            : noResult(status);
        // A gate change can conclude the run after the turn's gated write
        // failed. A run that it failed keeps that block.
        await concludeInOrder(check.repo, check.pr, async (db) => {
          const conclusion = (await runFailed(check.repo, check.id))
            ? "failure"
            : !conflict
              ? await finishIncompleteReview(
                  check.repo,
                  check.headSha,
                  output,
                  check.id,
                )
              : (await completeCheck(check, output)) && output.conclusion;
          if (conclusion && finished)
            await setConclusion(finished.id, conclusion, db);
        });
      }
    }
  }
}

// Eve ends the turn when a hook throws. So a failed read or write of the
// records is logged, and the review goes on without it.
const recorded =
  <E>(run: (event: E, ctx: HookContext) => Promise<void>) =>
  async (event: E, ctx: HookContext) => {
    try {
      await run(event, ctx);
    } catch (error) {
      logLine("error", "review.unrecorded", {
        sessionId: ctx.session.id,
        turnId: ctx.session.turn.id,
        ...errorFields(error),
      });
    }
  };

// Records each review in Neon. A turn becomes a review when checkout_pr checks
// out a PR, and submit_review adds its result. Each write is keyed by session
// and turn, so a retried step writes nothing twice, and a turn that is not a
// review writes nothing. On a GitHub PR of a repository the agent reviews, the
// review also posts a check run and a PR review. A failed GitHub write is
// logged and never stops the review.
export default defineHook({
  events: {
    "turn.started"(_event, ctx) {
      const at = ctx.now.toISOString();
      turn.update(() => ({
        startedAt: at,
        model: "",
        generationIds: [],
        compacted: false,
        check: null,
        stages: [{ stage: "preparing", at }],
        result: null,
        conflict: "",
        posted: "",
        superseded: "",
      }));
    },
    "call.requested": recorded(async (event, ctx) => {
      const turnId = event.scope?.turnId;
      if (!turnId) return;
      const { name } = event.data.capability;
      // A call names the connection alone when Eve cannot list its tools.
      if (name === "linear" || name.startsWith("linear__"))
        noteLinear(turnId, { tried: true });
      if (name === "checkout_pr") await prepareTurnCheck(ctx, turnId);
    }),
    "context.settled"(event) {
      if (event.scope?.turnId && event.data.kind === "compaction")
        turn.update((t) => ({ ...t, compacted: true }));
    },
    "model.requested": recorded(async (event, ctx) => {
      const turnId = event.scope?.turnId;
      if (turnId && !turn.get().model) await startRequest(ctx, turnId);
    }),
    "model.started"(event) {
      turn.update((t) => (t.model ? t : { ...t, model: event.data.modelId }));
    },
    "model.settled"(event) {
      const id = event.data.generationId;
      if (!id || !event.scope?.turnId) return;
      turn.update((t) =>
        t.generationIds.includes(id)
          ? t
          : { ...t, generationIds: [...t.generationIds, id] },
      );
    },
    "call.settled": recorded(async (event, ctx) => {
      const turnId = event.scope?.turnId;
      if (!turnId || cliReviewId(ctx)) return;
      const at = ctx.now.toISOString();
      const settled = call(ctx.view, event.data.callId);
      if (toolResultFrom(settled, startChecks)) {
        if (turn.get().check?.stage === "reviewing") {
          await advanceTurnCheck("verifying", at);
        }
        return;
      }
      const key = { sessionId: ctx.session.id, turnId };
      const submitted = toolResultFrom(settled, submitReview);
      if (submitted) {
        const { result } = submitted.output;
        turn.update((t) => ({ ...t, result }));
        if (turn.get().check?.headSha === result.headSha) {
          await advanceTurnCheck("publishing", at);
        }
        // A failed save still posts the review, whose threads then have no
        // record.
        try {
          await saveResult(key, result);
        } finally {
          const { check } = turn.get();
          if (check?.headSha === result.headSha) {
            await postThreads(key, check, result);
            await resolveFixed(check);
          }
        }
        return;
      }
      const checkout = toolResultFrom(settled, checkoutPr);
      if (!checkout) return;
      await startTurnCheck(ctx, checkout.output, at);
      turn.update((t) => ({
        ...t,
        result: null,
        conflict:
          checkout.output.conflicts.length > 0
            ? conflictNote(checkout.output)
            : "",
      }));
      const { startedAt, model, check } = turn.get();
      const routed = route.get();
      const r = routed?.turnId === turnId ? routed : null;
      const { headCommittedAt } = checkout.output;
      const checkRunId =
        check?.headSha === checkout.output.headSha && check.id !== 0
          ? check.id
          : null;
      await startReview({
        ...key,
        repo: checkout.output.repository,
        pr: checkout.output.pullRequest,
        baseSha: checkout.output.baseSha,
        headSha: checkout.output.headSha,
        headCommittedAt: new Date(headCommittedAt),
        // The channel that started the turn: "http" for API reviews such as
        // evals, and "channel:github" for a review on a PR.
        trigger: ctx.channel.kind ?? "unknown",
        authorAgent: r?.authorAgent ?? null,
        authorModel: r?.authorModel ?? null,
        routeRuleId: r?.rule?.id ?? null,
        reviewerModel: r?.model ?? model,
        startedAt: startedAt ? new Date(startedAt) : new Date(),
        checkRunId,
      });
    }),
    "turn.settled": recorded((event, ctx) =>
      finish(ctx, event.data.turnId, event.data.outcome),
    ),
  },
});
