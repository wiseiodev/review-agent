import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { upstreamCost } from "../cost";
import {
  type FindingOutcome,
  filesAt,
  findingRefs,
  fingerprint,
  inHeadOrder,
  neighborhood,
  prHistory,
  replayFindings,
} from "../history";
import type { Refusal } from "../refusal";
import {
  type EarlierFinding,
  findingRef,
  followsFindings,
  formatLocation,
  missingHistory,
  parseLocation,
  type ReviewedHead,
  type ReviewResult,
  type SinceLastReview,
} from "../review";
import { type Db, getDb, type Transaction } from "./client";
import {
  auditEvents,
  type Conclusion,
  findings,
  reviewRequests,
  reviews,
  type StageEvent,
} from "./schema";

export interface ReviewKey {
  sessionId: string;
  turnId: string;
}

const byKey = (key: ReviewKey) =>
  and(eq(reviews.sessionId, key.sessionId), eq(reviews.turnId, key.turnId));

/**
 * Creates the running review. A later checkout in the same turn, such as for a
 * push that joined the turn, moves the review to that head and its route until
 * its result is saved. A retried step writes the same values again.
 */
export async function startReview(
  review: ReviewKey & {
    repo: string;
    pr: number;
    baseSha: string;
    headSha: string;
    headCommittedAt: Date;
    trigger: string;
    authorAgent: string | null;
    authorModel: string | null;
    routeRuleId: string | null;
    reviewerModel: string;
    startedAt: Date;
    checkRunId: number | null;
  },
): Promise<void> {
  const { baseSha, headSha, headCommittedAt, checkRunId } = review;
  const { authorAgent, authorModel, routeRuleId, reviewerModel } = review;
  await getDb()
    .insert(reviews)
    .values(review)
    .onConflictDoUpdate({
      target: [reviews.sessionId, reviews.turnId],
      set: {
        baseSha,
        headSha,
        headCommittedAt,
        authorAgent,
        authorModel,
        routeRuleId,
        reviewerModel,
        checkRunId,
      },
      setWhere: isNull(reviews.commands),
    });
}

/**
 * Stores the review's result and findings once, then rebuilds the PR's finding
 * history with replayFindings. Saves for one PR run one at a time under an
 * advisory lock, so two reviews never rebuild from different rows.
 */
export async function saveResult(
  key: ReviewKey,
  result: ReviewResult,
): Promise<void> {
  const db = getDb();
  const [review] = await db
    .select()
    .from(reviews)
    .where(and(byKey(key), isNull(reviews.commands)));
  if (!review) return;

  const located = result.findings.map((f) => ({
    ...f,
    ...parseLocation(f.location),
  }));
  const files = await filesAt(review.repo, review.headSha, located);

  await db.transaction(async (tx) => {
    await lockPr(tx, review.repo, review.pr);
    const [saved] = await tx
      .update(reviews)
      .set({
        commands: result.commands,
        doneWhen: result.doneWhen,
        summary: result.summary,
        overview: result.overview,
        unavailableContext: result.unavailableContext,
        checksNotRun: result.checksNotRun,
        score: result.score,
        scoreReasons: result.scoreReasons,
        fixedFindings: result.fixedFindings ?? [],
        namesRepeats: true,
      })
      .where(and(eq(reviews.id, review.id), isNull(reviews.commands)))
      .returning({ id: reviews.id });
    if (!saved) return;
    if (located.length > 0) {
      await tx.insert(findings).values(
        located.map((f, i) => {
          const id = randomUUID();
          const lines = files[i];
          return {
            id,
            earlierFindingId: f.earlierFindingId ?? null,
            reviewId: review.id,
            repo: review.repo,
            pr: review.pr,
            fingerprint: fingerprint(
              f.file,
              f.line === null ? undefined : lines?.[f.line - 1],
              f.defect,
            ),
            context: neighborhood(lines, f.line),
            firstFindingId: id,
            severity: f.severity,
            position: i + 1,
            file: f.file,
            line: f.line,
            claim: f.defect,
            trigger: f.trigger,
            failure: f.failure,
            evidence: f.evidence,
            proof: f.proof,
            reproduction: f.reproduction ?? null,
            fix: f.fix,
            closingChecks: f.closingChecks ?? null,
            failingChecks: f.failingChecks ?? null,
          };
        }),
      );
    }

    const heads = await tx
      .select({
        id: reviews.id,
        headSha: reviews.headSha,
        fixedFindings: reviews.fixedFindings,
        namesRepeats: reviews.namesRepeats,
        startedAt: reviews.startedAt,
      })
      .from(reviews)
      .where(
        and(
          eq(reviews.repo, review.repo),
          eq(reviews.pr, review.pr),
          isNotNull(reviews.commands),
        ),
      )
      .orderBy(asc(reviews.headCommittedAt), asc(reviews.startedAt));
    // An escaped finding is settled after the PR merged
    // (agent/lib/escapes.ts), so the replay leaves out its whole chain. An
    // earlier copy in the chain would otherwise lose its successor and reopen.
    const escapedChains = tx
      .select({ id: findings.firstFindingId })
      .from(findings)
      .where(
        and(
          eq(findings.repo, review.repo),
          eq(findings.pr, review.pr),
          eq(findings.status, "escaped"),
        ),
      );
    const stored = await tx
      .select()
      .from(findings)
      .where(
        and(
          inArray(
            findings.reviewId,
            heads.map((h) => h.id),
          ),
          notInArray(findings.firstFindingId, escapedChains),
        ),
      )
      .orderBy(asc(findings.line));
    // Without every GitHub read, the replay cannot order heads or match copies.
    // The stored outcomes then stay, and the PR's next save rebuilds them.
    const github = prHistory(review.repo);
    const rebuilt = await (async () => {
      // A finding with a line but no context was saved while its file could
      // not be read, so its fingerprint fell back to the claim. Read the file
      // again, so the fingerprint follows the code like the others.
      for (const h of heads) {
        for (const f of stored) {
          if (f.reviewId !== h.id || f.line === null || f.context !== null) {
            continue;
          }
          const lines = await github.lines(f.file, h.headSha);
          if (!lines) continue;
          f.fingerprint = fingerprint(f.file, lines[f.line - 1], f.claim);
          f.context = neighborhood(lines, f.line);
          await tx
            .update(findings)
            .set({ fingerprint: f.fingerprint, context: f.context })
            .where(eq(findings.id, f.id));
        }
      }
      const ordered = await inHeadOrder(heads, github.isAncestor);
      const history = ordered.map((h) => ({
        headSha: h.headSha,
        startedAt: h.startedAt?.getTime(),
        fixedFindings: h.fixedFindings,
        namesRepeats: h.namesRepeats,
        findings: stored.filter((f) => f.reviewId === h.id),
      }));
      return {
        history,
        outcomes: await replayFindings(history),
      };
    })().catch((error: unknown) => {
      console.warn("Could not rebuild the PR's finding history", {
        repo: review.repo,
        pr: review.pr,
        error,
      });
      return null;
    });
    const outcomes = rebuilt?.outcomes ?? new Map<string, FindingOutcome>();
    for (const f of stored) {
      const outcome = outcomes.get(f.id);
      if (
        outcome &&
        (outcome.firstFindingId !== f.firstFindingId ||
          outcome.status !== f.status ||
          outcome.resolvedSha !== f.resolvedSha)
      ) {
        await tx.update(findings).set(outcome).where(eq(findings.id, f.id));
      }
    }
    // A new finding takes its defect's reference, or the PR's next number.
    // Without the rebuild, a repeat is not linked to its defect, so a failed
    // rebuild numbers nothing, and the PR's next save numbers its findings.
    // The PR's lock keeps two saves from taking one number.
    if (rebuilt) {
      const [{ lastRef }] = await tx
        .select({ lastRef: max(findings.ref) })
        .from(findings)
        .where(and(eq(findings.repo, review.repo), eq(findings.pr, review.pr)));
      const refs = findingRefs(
        rebuilt.history.map((h) => ({
          findings: h.findings.map((f) => ({
            ...f,
            firstFindingId:
              outcomes.get(f.id)?.firstFindingId ?? f.firstFindingId,
          })),
        })),
        lastRef ?? 0,
      );
      for (const [id, ref] of refs) {
        await tx.update(findings).set({ ref }).where(eq(findings.id, id));
      }
    }
    await copyDismissals(tx, review.repo, review.pr);
  });
}

/**
 * Takes the PR's lock until the transaction ends. Saves, dismissals, check
 * writes, and escapes of one PR take it, so each reads the others' commits.
 */
export async function lockPr(
  tx: Transaction,
  repo: string,
  pr: number,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${repo}), ${pr}::int)`,
  );
}

/**
 * Gives each undismissed copy of a dismissed defect that dismissal. A defect is
 * every finding that its stored chain (`first_finding_id`) or an
 * `earlierFindingId` link connects, in either direction and over any number of
 * links. A failed history rebuild leaves new repeats off their chain until the
 * PR's next save, and their links still join them. A finding on a dismissed
 * finding's line takes nothing, because two defects can share a line. Run under
 * the PR's advisory lock. Returns the reviews whose findings took a dismissal.
 */
export async function copyDismissals(
  tx: Transaction,
  repo: string,
  pr: number,
): Promise<string[]> {
  const { rows } = await tx.execute<{ review_id: string }>(sql`
    with recursive link(a, b) as (
      select id, first_finding_id from findings
        where repo = ${repo} and pr = ${pr}
      union
      select id, earlier_finding_id from findings
        where repo = ${repo} and pr = ${pr} and earlier_finding_id is not null
    ),
    edge(a, b) as (select a, b from link union select b, a from link),
    defect(id, member) as (
      select id, id from findings where repo = ${repo} and pr = ${pr}
      union
      select defect.id, edge.b from defect join edge on edge.a = defect.member
    )
    update findings f
    set dismissed_at = d.dismissed_at,
      dismissed_by = d.dismissed_by,
      dismissed_reason = d.dismissed_reason
    from defect join findings d on d.id = defect.member
    where f.id = defect.id
      and d.repo = f.repo and d.pr = f.pr
      and d.dismissed_at is not null and f.dismissed_at is null
    returning f.review_id`);
  return rows.map((row) => row.review_id);
}

/**
 * Dismisses a defect on its PR, from the admin or from a reply in its thread:
 * the finding `id`, or each finding that the review thread with first comment
 * `commentId` shows, and each copy of it. Records the dismissal in
 * audit_events. Returns the reviews whose findings it dismissed, none when the
 * finding is already dismissed, or null when no finding matches. The PR's
 * advisory lock makes a concurrent save of the PR wait.
 */
export async function dismissFindings(
  target: { id: string } | { repo: string; pr: number; commentId: number },
  actor: string,
  reason: string,
  comment?: string,
): Promise<string[] | null> {
  const where =
    "id" in target
      ? eq(findings.id, target.id)
      : and(
          eq(findings.repo, target.repo),
          eq(findings.pr, target.pr),
          eq(findings.githubCommentId, target.commentId),
        );
  return getDb().transaction(async (tx) => {
    const [finding] = await tx
      .select({
        repo: findings.repo,
        pr: findings.pr,
        file: findings.file,
        line: findings.line,
        ref: findings.ref,
      })
      .from(findings)
      .where(where)
      .limit(1);
    if (!finding) return null;
    await lockPr(tx, finding.repo, finding.pr);
    const dismissed = await tx
      .update(findings)
      .set({
        dismissedAt: new Date(),
        dismissedBy: actor,
        dismissedReason: reason,
      })
      .where(and(where, isNull(findings.dismissedAt)))
      .returning({ reviewId: findings.reviewId });
    if (dismissed.length === 0) return [];
    const copied = await copyDismissals(tx, finding.repo, finding.pr);
    const location = finding.line
      ? `${finding.file}:${finding.line}`
      : finding.file;
    const ref = finding.ref === null ? "" : `${findingRef(finding.ref)} `;
    await tx.insert(auditEvents).values({
      actor,
      action: "finding.dismiss",
      target: `${finding.repo}#${finding.pr} ${ref}${location}`,
      after: { reason, ...(comment && { comment }) },
    });
    return [...new Set([...dismissed.map((d) => d.reviewId), ...copied])];
  });
}

/**
 * Each review's result as its check shows it, with each finding's dismissal,
 * for the reviews that saved a result and have a check run.
 */
export async function checkReports(
  reviewIds: readonly string[],
  db: Transaction | Db = getDb(),
) {
  if (reviewIds.length === 0) return [];
  const rows = await db
    .select()
    .from(reviews)
    .where(inArray(reviews.id, [...reviewIds]));
  const found = await db
    .select()
    .from(findings)
    .where(inArray(findings.reviewId, [...reviewIds]))
    .orderBy(asc(findings.position), asc(findings.line));
  return rows.flatMap((r) => {
    if (r.checkRunId === null || r.score === null) return [];
    const own = found.filter((f) => f.reviewId === r.id);
    return [
      {
        id: r.id,
        repo: r.repo,
        pr: r.pr,
        checkRunId: r.checkRunId,
        reviewerModel: r.reviewerModel,
        costUsd: r.costUsd,
        report: {
          repo: r.repo,
          pr: r.pr,
          headSha: r.headSha,
          score: r.score,
          scoreReasons: r.scoreReasons ?? [],
          doneWhen: r.doneWhen ?? [],
          summary: r.summary ?? "",
          overview: r.overview,
          unavailableContext: r.unavailableContext,
          checksNotRun: r.checksNotRun,
          missing: missingHistory({
            fixedFindings: r.fixedFindings,
            untriggered: own.some((f) => f.trigger === null),
          }),
          commands: r.commands ?? [],
          reviewId: r.githubReviewId,
          findings: own.map((f) => ({
            ref: f.ref,
            severity: f.severity,
            location: formatLocation(f.file, f.line),
            defect: f.claim,
            trigger: f.trigger,
            failure: f.failure,
            evidence: f.evidence,
            proof: f.proof,
            reproduction: f.reproduction ?? null,
            fix: f.fix,
            closingChecks: f.closingChecks,
            failingChecks: f.failingChecks,
            thread: f.githubCommentId,
            dismissed: f.dismissedAt && {
              by: f.dismissedBy ?? "unknown",
              reason: f.dismissedReason ?? "",
            },
          })),
        },
      },
    ];
  });
}

/**
 * Concludes a review's check from its record while holding its PR's lock, and
 * records the conclusion. A dismissal takes the same lock, so each write reads
 * every dismissal that committed before it, and two dismissals at once cannot
 * leave the check stale.
 */
export async function writeCheck(
  review: { id: string; repo: string; pr: number },
  write: (
    record: Awaited<ReturnType<typeof checkReports>>[number],
    tx: Transaction,
  ) => Promise<Conclusion>,
): Promise<Conclusion | null> {
  return getDb().transaction(async (tx) => {
    await lockPr(tx, review.repo, review.pr);
    const [record] = await checkReports([review.id], tx);
    if (!record) return null;
    const conclusion = await write(record, tx);
    await setConclusion(review.id, conclusion, tx);
    return conclusion;
  });
}

/**
 * Runs `write` while it holds the PR's lock, as writeCheck does, so a check
 * write that has no review record, such as a paused head's, cannot interleave
 * with a review's conclusion.
 */
export async function underPrLock<T>(
  repo: string,
  pr: number,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    await lockPr(tx, repo, pr);
    return write(tx);
  });
}

/** Records the conclusion that a review's check run shows now. */
export async function setConclusion(
  id: string,
  conclusion: Conclusion,
  db: Transaction | Db,
): Promise<void> {
  await db.update(reviews).set({ conclusion }).where(eq(reviews.id, id));
}

/**
 * The latest review of each of the repository's heads, among `heads`. A caller
 * that holds a transaction passes it, so the read takes no second connection.
 */
export async function latestReviewsOf(
  repo: string,
  heads: readonly string[],
  db: Transaction | Db = getDb(),
) {
  if (heads.length === 0) return [];
  return db
    .selectDistinctOn([reviews.headSha], {
      id: reviews.id,
      headSha: reviews.headSha,
      checkRunId: reviews.checkRunId,
    })
    .from(reviews)
    .where(and(eq(reviews.repo, repo), inArray(reviews.headSha, [...heads])))
    .orderBy(reviews.headSha, desc(reviews.startedAt));
}

/**
 * The reviews whose results hold on the repository's head: the latest one with
 * a saved result and a check run in each PR that has the head. A later result
 * replaces the earlier ones of its PR, and not those of another PR.
 */
export async function resultsOfHead(
  repo: string,
  headSha: string,
  db: Transaction | Db,
): Promise<string[]> {
  const latest = await db
    .selectDistinctOn([reviews.pr], { id: reviews.id })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.headSha, headSha),
        isNotNull(reviews.score),
        isNotNull(reviews.checkRunId),
      ),
    )
    .orderBy(reviews.pr, desc(reviews.startedAt));
  return latest.map((r) => r.id);
}

/**
 * The head of the PR's newest running review with a check run, which a newly
 * accepted review waits for, or null. As in headReviewed, an eval's
 * review does not count. The channel reads it on the send lock's transaction.
 */
export async function runningHead(
  repo: string,
  pr: number,
  db: Transaction | Db = getDb(),
): Promise<string | null> {
  const [review] = await db
    .select({ headSha: reviews.headSha })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        eq(reviews.status, "running"),
        isNotNull(reviews.checkRunId),
      ),
    )
    .orderBy(desc(reviews.startedAt))
    .limit(1);
  return review?.headSha ?? null;
}

/**
 * Whether a review of the PR from the GitHub channel is running, with or
 * without a check run. A review whose check write failed has none, and it can
 * still report findings. An eval's review has another trigger.
 */
export async function reviewRunning(
  repo: string,
  pr: number,
  db: Transaction | Db = getDb(),
): Promise<boolean> {
  const [review] = await db
    .select({ id: reviews.id })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        eq(reviews.status, "running"),
        eq(reviews.trigger, "channel:github"),
      ),
    )
    .limit(1);
  return review !== undefined;
}

/** Rebuild read outcomes from reports, never from a legacy writer's derived fields.
 * If GitHub cannot order heads, keep all unsettled defects open. This fallback
 * still joins explicit repeats, and never resolves a thread on uncertain
 * history.
 */
async function currentFindings(repo: string, pr: number) {
  const db = getDb();
  const heads = await db
    .select()
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        isNotNull(reviews.commands),
      ),
    )
    .orderBy(asc(reviews.headCommittedAt), asc(reviews.startedAt));
  const rows = await db
    .select({ finding: findings, review: reviews })
    .from(findings)
    .innerJoin(reviews, eq(findings.reviewId, reviews.id))
    .where(and(eq(findings.repo, repo), eq(findings.pr, pr)))
    .orderBy(
      asc(reviews.startedAt),
      asc(findings.position),
      asc(findings.line),
    );
  const escaped = new Set(
    rows
      .filter(({ finding: f }) => f.status === "escaped")
      .map(({ finding: f }) => f.firstFindingId),
  );
  let ordered = heads;
  let orderedHeads = true;
  try {
    ordered = await inHeadOrder(heads, prHistory(repo, false).isAncestor);
  } catch {
    orderedHeads = false;
    console.warn("Could not order finding history; keeping defects open", {
      repo,
      pr,
    });
  }
  const outcomes = await replayFindings(
    ordered.map((r) => ({
      headSha: r.headSha,
      startedAt: r.startedAt.getTime(),
      fixedFindings: orderedHeads ? r.fixedFindings : [],
      namesRepeats: r.namesRepeats,
      findings: rows
        .filter(
          ({ finding: f }) =>
            f.reviewId === r.id && !escaped.has(f.firstFindingId),
        )
        .map(({ finding: f }) => f),
    })),
  );
  return {
    orderedHeads,
    rows: rows.map(({ finding, review }) => ({
      finding: { ...finding, ...outcomes.get(finding.id) },
      review,
    })),
  };
}

/**
 * The PR's findings with their outcome, oldest first and in each review's
 * report order. A finding that later reviews repeated appears once, with its
 * references, every report that showed it, and every thread that its copies
 * posted, because replies cite them and answer in any of them. Its
 * details come from the copy that the replay did not supersede, which a review
 * of an older head that started late cannot replace.
 */
export async function earlierFindings(
  repo: string,
  pr: number,
): Promise<EarlierFinding[]> {
  const rows = (await currentFindings(repo, pr)).rows.map(
    ({ finding: f, review: r }) => ({
      ...f,
      findingId: f.id,
      commentId: f.githubCommentId,
      headSha: r.headSha,
      at: r.postedAt ?? r.finishedAt ?? r.startedAt,
    }),
  );
  const byFinding = new Map<string, EarlierFinding>();
  const triggers = new Map<string, string[]>();
  for (const row of rows) {
    const earlier = byFinding.get(row.firstFindingId);
    const location = formatLocation(row.file, row.line);
    const reports = [
      ...(earlier?.reports ?? []),
      {
        head: row.headSha,
        number: row.position,
        location,
        at: row.at.toISOString(),
      },
    ];
    const commentIds = [
      ...new Set([
        ...(earlier?.commentIds ?? []),
        ...(row.commentId === null ? [] : [row.commentId]),
      ]),
    ];
    const refs = [
      ...new Set([...(earlier?.refs ?? []), ...(row.ref ? [row.ref] : [])]),
    ].sort((a, b) => a - b);
    // The original trigger first, then each other trigger that a linked report
    // gave, once each. Each one is an example of the finding, and a repeat
    // checks each one.
    const given = triggers.get(row.firstFindingId) ?? [];
    if (row.trigger && !given.includes(row.trigger)) given.push(row.trigger);
    triggers.set(row.firstFindingId, given);
    const trigger = given.join(" Another report's trigger: ") || null;
    byFinding.set(
      row.firstFindingId,
      earlier && row.status === "superseded"
        ? { ...earlier, refs, reports, commentIds, trigger }
        : {
            findingId: row.findingId,
            refs,
            reports,
            severity: row.severity,
            location,
            claim: row.claim,
            trigger,
            fix: row.fix,
            // The first report's list, so a repeat never changes it.
            closingChecks: earlier?.closingChecks ?? row.closingChecks,
            ...(row.dismissedAt && { dismissed: true }),
            sourceHead: row.headSha,
            failure: row.failure,
            status: row.status === "fixed" ? "fixed" : "open",
            fixedAt: row.resolvedSha,
            commentIds,
          },
    );
  }
  return [...byFinding.values()];
}

/**
 * What a saved review changed against the reviews before it. Null for a PR's
 * first review, for a review without a saved result, and when GitHub cannot
 * order the heads, which would show verified fixes as open.
 */
export async function sinceLastReview(
  key: ReviewKey,
): Promise<SinceLastReview | null> {
  const db = getDb();
  const [current] = await db.select().from(reviews).where(byKey(key));
  if (!current?.commands) return null;
  const [last] = await db
    .select({ head: reviews.headSha })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, current.repo),
        eq(reviews.pr, current.pr),
        isNotNull(reviews.commands),
        lt(reviews.startedAt, current.startedAt),
      ),
    )
    .orderBy(desc(reviews.startedAt))
    .limit(1);
  if (!last) return null;
  const { rows, orderedHeads } = await currentFindings(
    current.repo,
    current.pr,
  );
  if (!orderedHeads) return null;
  const defects = Map.groupBy(
    rows.filter(({ review }) => review.startedAt <= current.startedAt),
    ({ finding }) => finding.firstFindingId,
  );
  const since: SinceLastReview = {
    head: last.head,
    fixed: [],
    repeated: [],
    fresh: [],
    unreported: [],
  };
  for (const copies of defects.values()) {
    const all = copies.map((c) => c.finding);
    const own = all.find((f) => f.reviewId === current.id);
    // The copy that the replay did not supersede gives the details, as in
    // earlierFindings.
    const shown =
      own ?? all.findLast((f) => f.status !== "superseded") ?? all[0];
    // A finding of this report has its own reference. An earlier defect can
    // have more, when a history rebuild joined two.
    const refs = own ? [own.ref] : all.map((f) => f.ref);
    const named = {
      refs: [...new Set(refs.flatMap((ref) => ref ?? []))].sort(
        (a, b) => a - b,
      ),
      location: formatLocation(shown.file, shown.line),
    };
    if (own) {
      const earlier = all.some((f) => f.reviewId !== current.id);
      since[earlier ? "repeated" : "fresh"].push(named);
      continue;
    }
    // Fixed as fixedThreads reads it: a copy is fixed, and none is open.
    if (
      all.some((f) => f.status === "fixed") &&
      !all.some((f) => f.status === "open")
    ) {
      const verified = current.fixedFindings?.find((v) =>
        all.some((f) => f.id === v.findingId),
      );
      if (verified) {
        since.fixed.push({
          ...named,
          severity: shown.severity,
          claim: shown.claim,
          evidence: verified.evidence,
        });
      }
      continue;
    }
    since.unreported.push({
      ...named,
      dismissed: all.some((f) => f.dismissedAt !== null),
    });
  }
  return since;
}

/**
 * The PR's reviews that saved a result, oldest first, each with its head,
 * summary, overview, and the finding history that its record lacks. A summary
 * holds the review's findings beyond a cap, which no other record keeps. The
 * last review's head is the last reviewed head, and a later review updates its
 * overview.
 */
export async function reviewedHeads(
  repo: string,
  pr: number,
  db: Transaction | Db = getDb(),
): Promise<ReviewedHead[]> {
  const rows = await db
    .select({
      head: reviews.headSha,
      startedAt: reviews.startedAt,
      summary: reviews.summary,
      overview: reviews.overview,
      fixedFindings: reviews.fixedFindings,
      // An older version stored findings without triggers. Drizzle writes a
      // column without its table here, so the names are explicit.
      untriggered: sql<boolean>`exists (select 1 from ${findings} f where f.review_id = ${reviews}.id and f.trigger is null)`,
      findings: sql<number>`(select count(*)::int from ${findings} f where f.review_id = ${reviews}.id)`,
    })
    .from(reviews)
    .where(
      and(
        eq(reviews.repo, repo),
        eq(reviews.pr, pr),
        isNotNull(reviews.commands),
      ),
    )
    .orderBy(asc(reviews.startedAt));
  return rows.map((row) => ({
    head: row.head,
    at: row.startedAt.toISOString(),
    summary: row.summary,
    overview: row.overview,
    missing: missingHistory(row),
    findings: row.findings,
  }));
}

/**
 * The last reviewed head when the running review is a fix review: the PR's last
 * review reported findings. Null for any other review, and for a review that
 * already saved its result, such as a retried step's.
 */
export async function fixReview(key: ReviewKey): Promise<string | null> {
  const [current] = await getDb()
    .select({ repo: reviews.repo, pr: reviews.pr })
    .from(reviews)
    .where(and(byKey(key), isNull(reviews.commands)));
  if (!current) return null;
  const reviewed = await reviewedHeads(current.repo, current.pr);
  return followsFindings(reviewed) ? (reviewed.at(-1)?.head ?? null) : null;
}

/**
 * The closing checks that a repeat of `findingId` answers: the list of the
 * report that first gave it, which a repeat's links lead to. Null for a finding
 * saved before closing checks, and for an unknown ID. With `key`, only a
 * finding of that review's PR is known, so a report cannot publish the checks
 * of another PR.
 */
export async function closingChecksOf(
  findingId: string,
  key?: ReviewKey,
): Promise<string[] | null> {
  let within: SQL | undefined;
  if (key) {
    const [current] = await getDb()
      .select({ repo: reviews.repo, pr: reviews.pr })
      .from(reviews)
      .where(byKey(key));
    if (!current) return null;
    within = and(eq(findings.repo, current.repo), eq(findings.pr, current.pr));
  }
  let id: string | null = findingId;
  for (let hops = 0; id && hops < 50; hops++) {
    const [row] = await getDb()
      .select({
        checks: findings.closingChecks,
        earlier: findings.earlierFindingId,
      })
      .from(findings)
      .where(and(eq(findings.id, id), within));
    if (!row) return null;
    if (row.checks) return row.checks;
    id = row.earlier;
  }
  return null;
}

// Takes the lock of a head commit, which the repository's PRs share, until the
// transaction ends.
async function lockHead(
  tx: Transaction,
  key: string,
  headSha: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${key}), hashtext(${headSha}))`,
  );
}

// Runs `run` while it holds the lock for `key` of a PR number (lockPr) or of a
// head SHA (lockHead). Inside the transaction `outer`, the lock is taken on
// that connection and lasts until `outer` ends. Its wait then ends after 30
// seconds, because a required check never waits for another delivery that
// hangs. When the database cannot give the lock, `run` runs without it, and
// `locked` is false.
async function lockedOrNot<T>(
  key: string,
  target: number | string,
  run: (db: Transaction | Db, locked: boolean) => Promise<T>,
  outer?: Transaction | Db,
): Promise<T> {
  let started = false;
  try {
    return await (outer ?? getDb()).transaction(async (tx) => {
      // Set for each lock, because a refused lock's rollback also undoes it.
      if (outer) await tx.execute(sql`set local lock_timeout = '30s'`);
      await (typeof target === "number"
        ? lockPr(tx, key, target)
        : lockHead(tx, key, target));
      started = true;
      return run(tx, true);
    });
  } catch (error) {
    if (started) throw error;
    console.warn("Could not take the lock", { key, target, error });
    return run(outer ?? getDb(), false);
  }
}

/**
 * Runs `send` while it holds a lock for one PR, so two webhooks for the PR
 * never interleave their steps. Its key differs from saveResult's lock. With
 * `headSha`, it takes that head's lock second, on the same connection, so two
 * PRs with one head commit never decide the head's check at the same moment.
 * When the database cannot give a lock, `send` runs without it, and `locked` is
 * false. `send` gets the locks' transaction, so its reads take no second
 * connection from the pool. `send` never takes a lock of another PR, because
 * that PR's delivery can wait for this head.
 */
export function inOrder<T>(
  repo: string,
  pr: number,
  send: (db: Transaction | Db, locked?: boolean) => Promise<T>,
  headSha?: string,
): Promise<T> {
  return lockedOrNot(`${repo}:send`, pr, (db, sendLocked) =>
    headSha
      ? lockedOrNot(
          `${repo}:head`,
          headSha,
          (tx, headLocked) => send(tx, sendLocked && headLocked),
          db,
        )
      : send(db, sendLocked),
  );
}

/**
 * Runs `conclude` while it holds the lock of underPrLock, so no dismissal or
 * gate change writes a check between its reads and its write. Without the
 * lock, `conclude` still runs, because a required check never waits, and
 * `locked` is false. A caller that holds the send lock passes its transaction
 * as `outer`. Nothing takes the send lock or a head's lock inside this one, so
 * the locks cannot deadlock.
 */
export function concludeInOrder<T>(
  repo: string,
  pr: number,
  conclude: (db: Transaction | Db, locked: boolean) => Promise<T>,
  outer?: Transaction | Db,
): Promise<T> {
  return lockedOrNot(repo, pr, conclude, outer);
}

// A request older than this lost its turn, as a queued check run does.
const ABANDONED_REQUEST = sql`now() - interval '1 hour'`;

/**
 * Records a review request that the channel sent. The caller holds the PR's
 * send lock and passes its transaction. A savepoint keeps a failed write from
 * ending that transaction, because the request was already sent.
 */
export async function recordRequest(
  db: Transaction | Db,
  request: { repo: string; pr: number; headSha: string; push: boolean },
): Promise<void> {
  // The clock time, not the transaction's start: a later delivery's transaction
  // can start before the earlier one releases the PR's lock.
  await db.transaction((tx) =>
    tx
      .insert(reviewRequests)
      .values({ ...request, sentAt: sql`clock_timestamp()` }),
  );
}

/**
 * Settles the pending requests that a turn takes: its PR's requests for its
 * head of the turn's kind, push or other. A savepoint keeps a failed write
 * from ending the caller's transaction.
 */
export async function settleRequests(
  db: Transaction | Db,
  request: { repo: string; pr: number; headSha: string; push: boolean },
): Promise<void> {
  await db.transaction((tx) =>
    tx
      .update(reviewRequests)
      .set({ startedAt: sql`now()` })
      .where(
        and(
          eq(reviewRequests.repo, request.repo),
          eq(reviewRequests.pr, request.pr),
          eq(reviewRequests.headSha, request.headSha),
          eq(reviewRequests.push, request.push),
          isNull(reviewRequests.startedAt),
        ),
      ),
  );
}

/**
 * The heads of the review requests that the PR sent in the last hour, taken or
 * not. A review of one of them can still run.
 */
export async function requestedHeads(
  db: Transaction | Db,
  repo: string,
  pr: number,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ headSha: reviewRequests.headSha })
    .from(reviewRequests)
    .where(
      and(
        eq(reviewRequests.repo, repo),
        eq(reviewRequests.pr, pr),
        sql`${reviewRequests.sentAt} > ${ABANDONED_REQUEST}`,
      ),
    );
  return rows.map((row) => row.headSha);
}

/**
 * The pending requests, sent in the last hour, of the PR and of the head,
 * whichever PR sent them.
 */
export async function pendingRequests(
  db: Transaction | Db,
  repo: string,
  pr: number,
  headSha: string,
): Promise<{ pr: number; headSha: string; push: boolean; sentAt: Date }[]> {
  return db
    .select({
      pr: reviewRequests.pr,
      headSha: reviewRequests.headSha,
      push: reviewRequests.push,
      sentAt: reviewRequests.sentAt,
    })
    .from(reviewRequests)
    .where(
      and(
        eq(reviewRequests.repo, repo),
        or(eq(reviewRequests.pr, pr), eq(reviewRequests.headSha, headSha)),
        isNull(reviewRequests.startedAt),
        sql`${reviewRequests.sentAt} > ${ABANDONED_REQUEST}`,
      ),
    );
}

/**
 * Ends the running review with its status and AI Gateway cost. After a
 * refusal, the record names the refused model, and the fallback as the
 * reviewer.
 */
export async function finishReview(
  key: ReviewKey,
  status: "completed" | "failed" | "cancelled",
  generationIds: string[],
  compacted: boolean,
  refusal: Refusal | null,
  stageEvents: StageEvent[] | null,
): Promise<{
  id: string;
  reviewerModel: string;
  costUsd: number | null;
} | null> {
  const db = getDb();
  const running = and(byKey(key), eq(reviews.status, "running"));
  const [review] = await db
    .select({ id: reviews.id })
    .from(reviews)
    .where(running);
  if (!review) return null;
  const [finished] = await db
    .update(reviews)
    .set({
      status,
      finishedAt: new Date(),
      generationIds,
      compacted,
      stageEvents,
      costUsd: await upstreamCost(generationIds),
      ...(refusal && {
        refusedModel: refusal.model,
        reviewerModel: refusal.fallback,
      }),
    })
    .where(running)
    .returning({
      id: reviews.id,
      reviewerModel: reviews.reviewerModel,
      costUsd: reviews.costUsd,
    });
  return finished ?? null;
}

/**
 * The saved review's findings, each with its reference and the thread
 * comments of the earlier copies of its defect (one first_finding_id), newest
 * first.
 */
export async function findingThreads(key: ReviewKey): Promise<
  {
    id: string;
    position: number | null;
    ref: number | null;
    earlierThreads: number[];
  }[]
> {
  const db = getDb();
  const saved = await db
    .select({
      id: findings.id,
      reviewId: findings.reviewId,
      position: findings.position,
      ref: findings.ref,
      firstFindingId: findings.firstFindingId,
    })
    .from(findings)
    .innerJoin(reviews, eq(findings.reviewId, reviews.id))
    .where(byKey(key));
  if (saved.length === 0) return [];
  const earlier = await db
    .select({
      firstFindingId: findings.firstFindingId,
      commentId: findings.githubCommentId,
    })
    .from(findings)
    .innerJoin(reviews, eq(findings.reviewId, reviews.id))
    .where(
      and(
        inArray(
          findings.firstFindingId,
          saved.map((f) => f.firstFindingId),
        ),
        isNotNull(findings.githubCommentId),
        notInArray(
          findings.reviewId,
          saved.map((f) => f.reviewId),
        ),
      ),
    )
    .orderBy(desc(reviews.startedAt));
  return saved.map((f) => ({
    id: f.id,
    position: f.position,
    ref: f.ref,
    earlierThreads: earlier.flatMap((e) =>
      e.firstFindingId === f.firstFindingId && e.commentId !== null
        ? [e.commentId]
        : [],
    ),
  }));
}

/**
 * The threads of the PR's fixed defects: each thread of a defect (one
 * first_finding_id) that a review recorded as fixed and that no copy shows as
 * open. A repeat marks its earlier copy superseded, so the thread can be on
 * any copy. A dismissal keeps its copies open.
 */
export async function fixedThreads(repo: string, pr: number) {
  const { rows } = await currentFindings(repo, pr);
  const fixed = new Set(
    rows
      .filter(({ finding: f }) => f.status === "fixed")
      .map(({ finding: f }) => f.firstFindingId),
  );
  for (const { finding: f } of rows) {
    if (f.status === "open") fixed.delete(f.firstFindingId);
  }
  // A thread can show more than one defect, such as after a history split. It
  // is fixed only when each defect that it shows is fixed.
  const threads = new Map<number, boolean>();
  for (const { finding: f } of rows) {
    if (f.githubCommentId === null) continue;
    threads.set(
      f.githubCommentId,
      (threads.get(f.githubCommentId) ?? true) && fixed.has(f.firstFindingId),
    );
  }
  return [...threads].flatMap(([id, done]) => (done ? [id] : []));
}

/**
 * Records the PR review that gives the result in full, when it posted, and the
 * GitHub thread that shows each finding.
 */
export async function setFindingThreads(
  key: ReviewKey,
  githubReviewId: number,
  threads: { id: string; commentId: number }[],
): Promise<void> {
  const db = getDb();
  await db
    .update(reviews)
    .set({ githubReviewId, postedAt: new Date() })
    .where(byKey(key));
  for (const t of threads) {
    await db
      .update(findings)
      .set({ githubCommentId: t.commentId })
      .where(eq(findings.id, t.id));
  }
}
