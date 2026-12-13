import {
  type Comparison,
  cleanCliReviews,
  cliPrReport,
  cliReviewsOf,
  cliReviewUrl,
  currentConfiguration,
  linkCliReviews,
} from "./cli-reviews";
import { PRODUCT_NAME } from "./config";
import type { Db, Transaction } from "./db/client";
import {
  checkReports,
  inOrder,
  latestReviewsOf,
  pendingRequests,
  requestedHeads,
  resultsOfHead,
  reviewedHeads,
  reviewRunning,
  underPrLock,
  writeCheck,
} from "./db/reviews";
import type { Conclusion, GateMode, Severity } from "./db/schema";
import {
  BOT_NAME,
  GitHubWriteError,
  githubGraphql,
  githubJson,
  githubPages,
  githubWrite,
  openHeads,
} from "./github";
import { errorFields, logLine } from "./log";
import {
  cell,
  detailLines,
  factLines,
  findingBody,
  fittedReviewBody,
  historyNote,
  NO_FINDINGS,
  overviewLines,
  type ReviewRecords,
  refPrefix,
  severityName,
  threadUrl,
  unfenced,
} from "./report";
import {
  followsFindings,
  type MissingHistory,
  parseLocation,
  type Reply,
  type ReviewResult,
} from "./review";
import { DEFAULT_GATE, type Gate, readGate } from "./settings";

// What a review posts on a PR: a check run on the reviewed head, and one PR
// review with a thread for each new finding, up to the repository's thread
// limit. The check is a merge gate in blocking mode.

export const CHECK_NAME = PRODUCT_NAME;

// GitHub's limit for a check run's output summary, in characters.
const SUMMARY_LIMIT = 65_535;

// The reply in a finding's thread that dismisses it (agent/channels/github.ts).
export const DISMISS_COMMAND = `@${BOT_NAME} dismiss <reason>`;

/**
 * The right-side lines that a unified diff patch shows, added and context
 * lines, which GitHub accepts for an inline comment. A file without a patch,
 * such as a binary or very large file, shows none.
 */
export function diffLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  let line = 0;
  for (const text of (patch ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
    } else if (line > 0 && (text.startsWith("+") || text.startsWith(" "))) {
      lines.add(line++);
    }
  }
  return lines;
}

/**
 * Where a finding's thread goes: on its line when the PR's diff shows that
 * line, on its file when the PR changes the file, and otherwise only in the
 * review's summary.
 */
export function placement(
  location: string,
  prFiles: ReadonlyMap<string, ReadonlySet<number>>,
): "line" | "file" | "summary" {
  const { file, line } = parseLocation(location);
  const shown = prFiles.get(file);
  if (!shown) return "summary";
  return line !== null && shown.has(line) ? "line" : "file";
}

/**
 * The earlier threads that the review's findings repeat and that are still
 * unresolved, by the finding's number. Such a repeat gets no new thread. A
 * defect whose earlier threads are all resolved gets a new one.
 */
export function openThreads(
  saved: readonly {
    position: number | null;
    earlierThreads: readonly number[];
  }[],
  threads: ReadonlyMap<number, { resolved: boolean }>,
): Map<number, number> {
  const open = new Map<number, number>();
  for (const f of saved) {
    const thread = f.earlierThreads.find(
      (id) => threads.get(id)?.resolved === false,
    );
    if (f.position !== null && thread !== undefined) {
      open.set(f.position, thread);
    }
  }
  return open;
}

/**
 * A finding as the check shows it, with its reference, its facts, the root
 * comment of its thread, and its dismissal when a person made one. A record
 * of an older version can lack a trigger and a fix direction.
 */
export interface CheckFinding {
  ref?: number | null;
  severity: Severity;
  location: string;
  defect: string;
  trigger?: string | null;
  failure: string;
  proof?: ReviewResult["findings"][number]["proof"] | null;
  evidence: string;
  fix?: string | null;
  closingChecks?: string[] | null;
  failingChecks?: number[] | null;
  reproduction?: ReviewResult["findings"][number]["reproduction"] | null;
  thread?: number | null;
  dismissed?: { by: string; reason: string } | null;
}

/**
 * A review's result as the check shows it, from its record or from the turn.
 * When the PR review posted, it gives the details, and the check stays a short
 * verdict.
 */
export type CheckReport = Pick<
  ReviewResult,
  "headSha" | "score" | "scoreReasons" | "doneWhen" | "summary" | "commands"
> & {
  repo: string;
  pr: number;
  // Null for a review that an older version saved.
  overview?: ReviewResult["overview"] | null;
  // Null for a review that an older version saved.
  checksNotRun?: ReviewResult["checksNotRun"] | null;
  // Null for a review that an older version saved.
  unavailableContext?: ReviewResult["unavailableContext"] | null;
  // The finding history that an older version left out of the record.
  missing?: MissingHistory[];
  // The PR review, or null when it did not post or was not recorded.
  reviewId: number | null;
  findings: readonly CheckFinding[];
};

export interface GateSettings {
  mode: GateMode | "off";
  blockSeverity: Severity;
}

/**
 * The gate that concludes a check. Reviews that are off block nothing, as a
 * paused gate does, so turning them off unblocks each open PR. A spent budget
 * stops new reviews only, so a finished review still gates its head.
 */
export function checkGate(gate: Gate): GateSettings {
  return {
    mode: gate.skip === "off" ? "off" : gate.mode,
    blockSeverity: gate.blockSeverity,
  };
}

export interface CheckOutput {
  title: string;
  summary: string;
  conclusion: Conclusion;
}

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

const AT_OR_ABOVE: Record<Severity, string> = {
  high: "High",
  medium: "Medium or above",
  low: "Low or above",
};

/**
 * The findings that fail the check in blocking mode: each undismissed finding
 * at the blocking severity or above. Every other mode blocks nothing.
 */
export function blockingFindings<T extends CheckFinding>(
  findings: readonly T[],
  gate: GateSettings | null,
): T[] {
  if (gate?.mode !== "blocking") return [];
  return findings.filter(
    (f) => !f.dismissed && RANK[f.severity] >= RANK[gate.blockSeverity],
  );
}

/**
 * The check's conclusion. Only blocking mode passes or fails a review. Advisory
 * and paused, and a review whose gate could not be read, are neutral, which
 * GitHub counts as passing, so a broken reviewer never blocks a merge.
 */
export function gateConclusion(
  findings: readonly CheckFinding[],
  gate: GateSettings | null,
): Conclusion {
  if (gate?.mode !== "blocking") return "neutral";
  return blockingFindings(findings, gate).length > 0 ? "failure" : "success";
}

/**
 * The verdict that the check's title and the admin show: the score and the
 * count of undismissed High and Medium findings.
 */
export function verdictText(
  score: number,
  findings: readonly { severity: Severity; dismissed?: unknown }[],
): string {
  const open = findings.filter((f) => !f.dismissed);
  const count = (severity: Severity) =>
    open.filter((f) => f.severity === severity).length;
  const dismissed = findings.length - open.length;
  return `Merge confidence ${score}/5: ${count("high")} High, ${count("medium")} Medium${dismissed > 0 ? `, ${dismissed} dismissed` : ""}`;
}

function gateLine(blocking: number, gate: GateSettings | null): string {
  if (!gate) {
    return "Gate: the review records could not be read, so this check does not block the merge.";
  }
  if (gate.mode !== "blocking") {
    return `Gate: ${gate.mode}. This check does not block the merge.`;
  }
  const at = AT_OR_ABOVE[gate.blockSeverity];
  return blocking === 0
    ? `Gate: blocking at ${at}. No undismissed finding at ${at}, so this check passes.`
    : `Gate: blocking at ${at}. ${blocking} undismissed ${blocking === 1 ? "finding" : "findings"} at ${at} ${blocking === 1 ? "blocks" : "block"} the merge. Fix ${blocking === 1 ? "it" : "them"} and push, or dismiss a wrong finding: reply \`${DISMISS_COMMAND}\` in its thread, or dismiss it in the admin.`;
}

/**
 * The check run's title, summary, and conclusion for a review with a result.
 * The summary is the verdict: the score, the gate, each finding that blocks
 * the merge, and a link to the PR review, which gives the rest. Without a
 * recorded PR review, the check gives the review in full instead, so a review
 * that could not post still shows its findings.
 */
export function checkOutput(
  report: CheckReport,
  model: string,
  costUsd: number | null,
  gate: GateSettings | null,
): CheckOutput {
  const { repo, pr } = report;
  const blocking = blockingFindings(report.findings, gate);
  const conclusion = gateConclusion(report.findings, gate);
  const verdict = verdictText(report.score, report.findings);
  const note = historyNote(report.missing);
  const rest =
    report.reviewId === null
      ? [
          "",
          "No PR review was recorded for this head, so this check gives the review in full.",
          ...report.scoreReasons.map((reason) => `- ${unfenced(reason)}`),
          "",
          ...overviewLines(report.overview),
          "## Findings",
          "",
          ...(report.findings.length === 0
            ? [NO_FINDINGS]
            : report.findings.flatMap((f) => [
                `- **${refPrefix(f.ref)}${severityName(f)}** \`${f.location}\`: ${unfenced(cell(f.defect))}${f.dismissed ? ` Dismissed by ${f.dismissed.by}: ${cell(f.dismissed.reason)}` : ""}`,
                ...factLines(f, "  ", cell),
              ])),
          ...detailLines(report),
        ]
      : [
          "",
          `[Full review](https://github.com/${repo}/pull/${pr}#pullrequestreview-${report.reviewId}): what the PR changes, each finding, the reasons for the score, the Done-when items, and the commands.`,
        ];
  const summary = [
    `**\`${report.headSha.slice(0, 7)}\` · ${verdict}**`,
    "",
    gateLine(blocking.length, gate),
    ...(blocking.length === 0
      ? []
      : [
          "",
          ...blocking.map((f) => {
            const at = f.thread
              ? `[\`${f.location}\`](${threadUrl(repo, pr, f.thread)})`
              : `\`${f.location}\``;
            return `- **${refPrefix(f.ref)}${severityName(f)}** ${at}: ${unfenced(cell(f.defect))}`;
          }),
        ]),
    ...(note ? ["", note] : []),
    ...rest,
    "",
    `Model: \`${model}\` · Cost: ${costUsd === null ? "unknown" : `$${costUsd.toFixed(2)}`}`,
  ].join("\n");
  return {
    title: conclusion === "failure" ? `Blocked · ${verdict}` : verdict,
    summary: summary.slice(0, SUMMARY_LIMIT),
    conclusion,
  };
}

/** A neutral check output, for a head that has no review result. */
export const neutral = (title: string, summary: string): CheckOutput => ({
  title,
  summary,
  conclusion: "neutral",
});

type Status = "completed" | "failed" | "cancelled" | "unstarted";

const NO_RESULT: Record<Status, string> = {
  completed: "The review ended without a result.",
  failed: "The review failed before it submitted a result.",
  cancelled:
    "The review was cancelled before it submitted a result, such as at its cost limit.",
  unstarted: "The review could not start.",
};

/**
 * A review without a result passes its check, so a failed review never blocks
 * a merge.
 */
export const noResult = (status: Status) =>
  neutral(
    `No review result (${status === "unstarted" ? "not started" : status})`,
    `${NO_RESULT[status]} This check passes, so a review that fails never blocks the merge. Push, or post a comment that names @${BOT_NAME}, to start another.`,
  );

/**
 * The check output of a review that the channel accepted, while it waits for
 * its turn: the running review of the PR that it waits for, or the
 * start of the reviewer.
 */
export function waiting(runningHead: string | null) {
  return runningHead
    ? {
        title: `Queued: waiting for the review of ${runningHead.slice(0, 7)}`,
        summary: `A review of this PR is running on \`${runningHead.slice(0, 7)}\`. The reviews of a PR run one at a time, so the review of this head starts when that review ends.`,
      }
    : {
        title: "Queued: waiting for the reviewer to start",
        summary: `The ${CHECK_NAME} accepted a review of this head. The check starts when the reviewer checks out the head.`,
      };
}

// The agent's newest check run on the head, when it is queued, or null. GitHub
// does not say how its `latest` filter orders a queued run, so this reads every
// run of the check's name and takes the newest ID.
export async function queuedRun(repo: string, headSha: string) {
  const newest = await newestRun(repo, headSha);
  return newest?.status === "queued" ? newest.id : null;
}

// A review waits for minutes behind the PR's running review. A queued run
// older than this lost its review, such as when GitHub saved the run and both
// the response and the next read failed.
const ABANDONED_QUEUED_RUN_MS = 60 * 60 * 1000;

// The `external_id` of a queued run that the admin's action reserved, before
// and after it sends the review. The send follows the reservation
// directly, so an unsent run lost its request much sooner than a sent run.
const UNSENT_REVIEW = "open-review-unsent";
const SENT_REVIEW = "open-review-sent";
const ABANDONED_UNSENT_RUN_MS = 5 * 60 * 1000;

/**
 * Whether a review waits to start on the head: the head's newest run is queued
 * and is not abandoned. So an abandoned run hides a head from the admin's
 * action only for its limit, and the next review takes that run.
 */
export async function reviewWaits(
  repo: string,
  headSha: string,
): Promise<boolean> {
  return waits(await newestRun(repo, headSha));
}

function waits(newest: Awaited<ReturnType<typeof newestRun>>): boolean {
  if (newest?.status !== "queued") return false;
  const limit =
    newest.external_id === UNSENT_REVIEW
      ? ABANDONED_UNSENT_RUN_MS
      : ABANDONED_QUEUED_RUN_MS;
  return Date.now() - Date.parse(newest.started_at ?? "") < limit;
}

// The start of the `external_id` of a run that a clean CLI review concluded.
const CLI_REVIEW = "cli-review:";

// The CLI review whose check this run is, or null.
function cliReviewOf(
  run: Awaited<ReturnType<typeof newestRun>>,
): string | null {
  return run?.status === "completed" && run.external_id?.startsWith(CLI_REVIEW)
    ? run.external_id.slice(CLI_REVIEW.length)
    : null;
}

/**
 * Whether the head's newest run takes the head from the admin's action: a
 * review waits to start (`reviewWaits`), or a clean CLI review concluded the
 * head. A person who wants a PR review of that head names the agent in a
 * comment.
 */
export async function headTaken(
  repo: string,
  headSha: string,
): Promise<boolean> {
  const newest = await newestRun(repo, headSha);
  return waits(newest) || cliReviewOf(newest) !== null;
}

/**
 * The newer head whose review supersedes this PR's queued push review of
 * `headSha`, or null. A check run belongs to a commit, so it cannot
 * show which PR sent a review, and the channel's record of each sent request
 * decides (recordRequest). All of these must hold:
 * - The PR's head is no longer `headSha`.
 * - This PR sent a push request for `headSha`, and later a request for
 *   another head whose newest run is still queued, so its review waits. The
 *   channel admitted that request under the settings, the PR review limit,
 *   and the trigger policy when it arrived.
 * - No other request waits on `headSha`: another PR's, or a comment's on
 *   this PR. No other open PR has `headSha` as its head, so a missing record
 *   or a send of another PR at the same time cannot lose a waiting review.
 * - The older head's newest run is queued, so the skip never passes a run that
 *   a review started.
 * Each other case keeps the older review. The caller holds the PR's send lock,
 * so no delivery of this PR sends during the read, and passes its transaction.
 */
export async function supersedingHead(
  repo: string,
  pr: number,
  headSha: string,
  db: Transaction | Db,
): Promise<string | null> {
  const pull = await githubJson<{ head: { sha: string } }>(
    `/repos/${repo}/pulls/${pr}`,
  );
  if (pull.head.sha === headSha) return null;
  const pending = await pendingRequests(db, repo, pr, headSha);
  const own = pending.filter(
    (r) => r.pr === pr && r.headSha === headSha && r.push,
  );
  if (
    own.length === 0 ||
    pending.some((r) => r.headSha === headSha && !(r.pr === pr && r.push))
  ) {
    return null;
  }
  const sent = Math.min(...own.map((r) => r.sentAt.getTime()));
  const later = pending
    .filter(
      (r) => r.pr === pr && r.headSha !== headSha && r.sentAt.getTime() > sent,
    )
    .sort((x, y) => y.sentAt.getTime() - x.sentAt.getTime());
  let newer: string | null = null;
  for (const r of later) {
    if (await reviewWaits(repo, r.headSha)) {
      newer = r.headSha;
      break;
    }
  }
  if (newer === null) return null;
  const older = await newestRun(repo, headSha);
  if (older?.status !== "queued") return null;
  const pulls = await githubJson<
    { number: number; state: string; head: { sha: string } }[]
  >(`/repos/${repo}/commits/${headSha}/pulls`);
  return pulls.some(
    (p) => p.number !== pr && p.state === "open" && p.head.sha === headSha,
  )
    ? null
    : newer;
}

// The most check runs that GitHub lists on one page.
const RUNS_PAGE = 100;

// The agent's newest check run on the head, which GitHub reads, or null.
async function runsOnHead(repo: string, headSha: string, page = 1) {
  const { check_runs: runs } = await githubJson<{
    check_runs: {
      id: number;
      status: string;
      conclusion?: string | null;
      started_at: string | null;
      external_id: string | null;
      app: { slug: string } | null;
    }[];
  }>(
    `/repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(CHECK_NAME)}&filter=all&per_page=${RUNS_PAGE}${page > 1 ? `&page=${page}` : ""}`,
  );
  return runs;
}

type Run = Awaited<ReturnType<typeof runsOnHead>>[number];

const newestOf = (runs: Run[]) =>
  runs
    .filter((r) => r.app?.slug === BOT_NAME)
    .reduce<Run | null>((a, r) => (a && a.id > r.id ? a : r), null);

async function newestRun(repo: string, headSha: string) {
  return newestOf(await runsOnHead(repo, headSha));
}

// During a history outage GitHub still owns the previous conclusion on this
// commit. A neutral re-review must not hide the last completed failure. The
// caller holds the PR's result lock (concludeInOrder), so a dismissal cannot
// clear that failure between the read and the write.
export async function finishIncompleteReview(
  repo: string,
  headSha: string,
  output: CheckOutput,
  ownedRun?: number,
) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = await runsOnHead(repo, headSha, page).catch(() => null);
    if (!batch) {
      if (ownedRun) await finishCheck(repo, ownedRun, output);
      else await postNeutralCheck(repo, headSha, output);
      return output.conclusion;
    }
    all.push(...batch.filter((r) => r.app?.slug === BOT_NAME));
    if (batch.length < 100) break;
  }
  all.sort((a, b) => b.id - a.id);
  const latest = ownedRun ? all.find((r) => r.id === ownedRun) : all[0];
  if (
    latest?.status === "completed" ||
    (!ownedRun && latest?.status === "in_progress")
  )
    return;
  if (latest) {
    const previous = all.find(
      (r) => r.id < latest.id && r.status === "completed",
    );
    const verdict: CheckOutput =
      previous?.conclusion === "failure"
        ? {
            conclusion: "failure",
            title: "Incomplete review: previous block still applies",
            summary:
              "The reviewer could not complete this review. The last completed check on this commit blocked the merge.",
          }
        : output;
    await finishCheck(repo, latest.id, verdict);
    return verdict.conclusion;
  } else if (!ownedRun) {
    await postNeutralCheck(repo, headSha, output);
    return output.conclusion;
  }
}

/**
 * The head's newer run that a review's conclusion also takes, or null. GitHub
 * reads the head's newest run, so a run that no review owns and that is newer
 * than the review's run would hide its conclusion: a queued review that a
 * pause, a turn that ended before checkout, or a failed send passed. That run
 * takes the conclusion of the head's latest review. While reviews are off or
 * paused, a queued run takes it too, so it passes. A queued run under an
 * active gate stays queued for its review, and a running review owns an
 * in-progress run. It reads on the PR lock's transaction `tx`.
 */
async function hiddenRun(
  record: { id: string; repo: string; checkRunId: number },
  headSha: string,
  gate: GateSettings,
  tx: Transaction,
): Promise<number | null> {
  const newest = await newestRun(record.repo, headSha);
  if (!newest || newest.id <= record.checkRunId) return null;
  const passing = gate.mode === "off" || gate.mode === "paused";
  if (newest.status !== "completed" && !(passing && newest.status === "queued"))
    return null;
  const [latest] = await latestReviewsOf(record.repo, [headSha], tx);
  return latest?.id === record.id ? newest.id : null;
}

/**
 * Posts a queued check run on the head of a review that the channel accepted,
 * before its turn checks out the head. When the head's newest run is
 * already queued, the review shares that run, so no run is left queued.
 * Returns the ID of the run that it posted, or null when it posted none.
 */
export async function queueCheck(
  repo: string,
  headSha: string,
  output: { title: string; summary: string },
): Promise<number | null> {
  if ((await queuedRun(repo, headSha)) !== null) return null;
  const run = await githubWrite<{ id: number }>(
    "POST",
    `/repos/${repo}/check-runs`,
    {
      name: CHECK_NAME,
      head_sha: headSha,
      status: "queued",
      started_at: new Date().toISOString(),
      output,
    },
  );
  return run.id;
}

/**
 * Reserves the head for a review that the admin's action starts, under the PR's
 * lock and the head's lock, when `reviewWaits` found no waiting review. A new
 * or renewed queued run stops a second request. An abandoned run is renewed, or
 * its age would let the next request through. A run that GitHub saved without a
 * response takes the review. When that read also fails, the run stays marked
 * unsent, so the head can start again soon after GitHub recovers.
 */
export async function reserveCheck(
  repo: string,
  headSha: string,
  output: { title: string; summary: string },
): Promise<number> {
  const reservation = {
    status: "queued",
    started_at: new Date().toISOString(),
    external_id: UNSENT_REVIEW,
    output,
  };
  const abandoned = await queuedRun(repo, headSha);
  if (abandoned !== null) {
    await githubWrite(
      "PATCH",
      `/repos/${repo}/check-runs/${abandoned}`,
      reservation,
    );
    return abandoned;
  }
  try {
    const run = await githubWrite<{ id: number }>(
      "POST",
      `/repos/${repo}/check-runs`,
      { name: CHECK_NAME, head_sha: headSha, ...reservation },
    );
    return run.id;
  } catch (error) {
    const saved = await queuedRun(repo, headSha).catch(() => null);
    if (saved === null) throw error;
    return saved;
  }
}

/**
 * After a send, renews the head's queued run and marks it as sent. A review
 * now waits behind that run, whoever posted it, so the admin's action must not
 * count the run as abandoned.
 */
export async function markReviewSent(
  repo: string,
  headSha: string,
): Promise<void> {
  const run = await queuedRun(repo, headSha);
  if (run === null) return;
  await githubWrite("PATCH", `/repos/${repo}/check-runs/${run}`, {
    started_at: new Date().toISOString(),
    external_id: SENT_REVIEW,
  });
}

// What the check says at each stage of a review. Each stage names work
// that an event of the turn showed, so the check never estimates a percentage.
const STAGES = {
  preparing: {
    title: "Preparing",
    summary: `The ${CHECK_NAME} is checking out this head and installing its runtime.`,
  },
  reviewing: {
    title: "Reviewing",
    summary: `The ${CHECK_NAME} is reviewing this head.`,
  },
  verifying: {
    title: "Verifying",
    summary: `The ${CHECK_NAME} finished reading this change and started its checks on this head.`,
  },
  publishing: {
    title: "Publishing",
    summary: `The ${CHECK_NAME} finished reviewing this head and is posting the result.`,
  },
};

interface StageTarget {
  repo: string;
  pr: number;
  headSha: string;
}

/**
 * Writes a stage's output on the run that `run` finds, or on no run when it
 * finds none. The write sends no status, so the run stays as it is. It holds
 * the PR's lock, as a conclusion does, so a stage cannot replace a conclusion
 * that an admin change wrote. A stage only informs, so a failure is logged and
 * the review continues.
 */
async function writeStage(
  { repo, pr, headSha }: StageTarget,
  stage: keyof typeof STAGES,
  run: () => Promise<number | null>,
): Promise<void> {
  try {
    await underPrLock(repo, pr, async () => {
      const id = await run();
      if (id === null) return;
      await githubWrite("PATCH", `/repos/${repo}/check-runs/${id}`, {
        output: STAGES[stage],
      });
    });
  } catch (error) {
    logLine("warn", "github.check_stage_unwritten", {
      repository: repo,
      pullRequest: pr,
      headSha,
      stage,
      ...errorFields(error),
    });
  }
}

/**
 * Shows that the reviewer is preparing the head, on the head's queued run. The
 * run stays queued until checkout_pr returns, because a queued run is what
 * holds the head for its review (`reviewWaits`) and what a review that ends
 * before checkout concludes (`postNeutralCheck`).
 */
export function prepareCheck(target: StageTarget): Promise<void> {
  return writeStage(target, "preparing", () =>
    queuedRun(target.repo, target.headSha),
  );
}

/**
 * Moves a running review's check to a later stage. A run that is no longer in
 * progress keeps its output, such as a `Not reviewed` check from a pause.
 */
export function advanceCheck(
  target: StageTarget & { id: number },
  stage: "verifying" | "publishing",
): Promise<void> {
  const { id, repo } = target;
  return writeStage(target, stage, async () => {
    const run = await githubJson<{ status: string }>(
      `/repos/${repo}/check-runs/${id}`,
    );
    return run.status === "in_progress" ? id : null;
  });
}

/**
 * Starts the check run on the reviewed head. The head's queued run, which the
 * channel posted when it accepted the review, becomes this run. A failed start
 * of that run is logged and keeps its ID, so the turn still concludes it. A
 * failed read posts a new run, which GitHub reads in place of the queued one.
 * Returns the run's ID and the time that its review was accepted, which this
 * start replaces. That time is null when no run was queued, and when a send
 * renewed the run and marked it (`markReviewSent`), because the renewed time
 * can belong to a later request for the head.
 */
export async function startCheck(
  repo: string,
  headSha: string,
): Promise<{ id: number; queuedAt: string | null }> {
  const start = {
    status: "in_progress",
    started_at: new Date().toISOString(),
    output: STAGES.reviewing,
  };
  const newest = await newestRun(repo, headSha).catch(() => null);
  if (newest?.status === "queued") {
    await githubWrite(
      "PATCH",
      `/repos/${repo}/check-runs/${newest.id}`,
      start,
    ).catch((error: unknown) =>
      logLine("warn", "github.check_unstarted", {
        repository: repo,
        headSha,
        ...errorFields(error),
      }),
    );
    return {
      id: newest.id,
      queuedAt: newest.external_id ? null : newest.started_at,
    };
  }
  const run = await githubWrite<{ id: number }>(
    "POST",
    `/repos/${repo}/check-runs`,
    { name: CHECK_NAME, head_sha: headSha, ...start },
  );
  return { id: run.id, queuedAt: null };
}

/**
 * Whether the check run concluded `failure`. A failed read gives false, so its
 * caller still concludes the run.
 */
export async function runFailed(repo: string, id: number): Promise<boolean> {
  const run = await githubJson<{ conclusion?: string | null }>(
    `/repos/${repo}/check-runs/${id}`,
  ).catch(() => null);
  return run?.conclusion === "failure";
}

/**
 * Completes the check run, or concludes a completed one again, such as after
 * a dismissal.
 */
export async function finishCheck(
  repo: string,
  id: number,
  { conclusion, ...output }: CheckOutput,
): Promise<void> {
  await githubWrite("PATCH", `/repos/${repo}/check-runs/${id}`, {
    status: "completed",
    conclusion,
    completed_at: new Date().toISOString(),
    output,
  });
}

const UNREVIEWED = {
  off: "Reviews are off for this repository.",
  paused: "Reviews are paused for this repository.",
  budget: "This month's review budget for this repository is spent.",
  mentions: `Reviews start only when a PR comment names @${BOT_NAME}.`,
  superseded:
    "A newer push to this PR waits for its own review, so the review of this head did not start.",
};

/**
 * The check output for a head that gets no review, with the reason. The limit
 * reason names the repository's PR review limit.
 */
export const unreviewed = (
  reason: keyof typeof UNREVIEWED | "limit",
  limit: number | null = null,
) => ({
  title: `Not reviewed: ${reason}`,
  summary: `${
    reason === "limit"
      ? `This PR had ${limit} reviews, this repository's limit for automatic reviews. A PR comment that names @${BOT_NAME} starts another review.`
      : UNREVIEWED[reason]
  } This check passes, so it never blocks the merge.`,
});

/**
 * Completes the head's queued run with a passing output, when the head's newest
 * run is queued. Returns whether it completed a run.
 */
async function finishQueued(
  repo: string,
  headSha: string,
  output: { title: string; summary: string },
): Promise<boolean> {
  const queued = await queuedRun(repo, headSha);
  if (queued === null) return false;
  await finishCheck(repo, queued, { conclusion: "neutral", ...output });
  return true;
}

/**
 * Posts a completed, neutral check run on a head that gets no review, with the
 * reason, so a required check never waits for a review that will not run. The
 * head's queued run takes the reason, so no run is left queued. Returns
 * whether it wrote a run.
 *
 * With `keepCli`, a clean CLI review's check that is the head's newest run
 * stays. That check already passes the head and links its review, and a newer
 * run would hide it. With `locks`, the connection that holds both locks of the
 * PR, a head whose last completed check failed keeps that block while it
 * stands. One read of the head's runs decides each of them, and a failed read
 * posts the reason.
 */
export async function postNeutralCheck(
  repo: string,
  headSha: string,
  output: { title: string; summary: string },
  keepCli = false,
  locks?: Transaction | Db,
): Promise<boolean> {
  const runs = await runsOnHead(repo, headSha).catch(() => []);
  const newest = newestOf(runs);
  if (keepCli && cliReviewOf(newest)) return false;
  const last = newestOf(runs.filter((r) => r.status === "completed"));
  if (
    locks &&
    last?.conclusion === "failure" &&
    (await blockStands(repo, headSha, locks))
  )
    return false;
  const finished =
    newest?.status === "queued" &&
    (await finishCheck(repo, newest.id, {
      conclusion: "neutral",
      ...output,
    }).then(
      () => true,
      () => false,
    ));
  if (finished) return true;
  await githubWrite("POST", `/repos/${repo}/check-runs`, {
    name: CHECK_NAME,
    head_sha: headSha,
    status: "completed",
    conclusion: "neutral",
    completed_at: new Date().toISOString(),
    output,
  });
  return true;
}

/**
 * Whether the block that a head's failed check shows still stands under the
 * gate now. A gate change concludes the open heads only, so a head that a push
 * returns to can show a block that the settings ended. The failed run
 * does not name the review that blocked: two PRs can share a head, and a run
 * can copy the block of another review (hiddenRun, finishIncompleteReview). But
 * each block comes from a review of the head, so it stands while the latest
 * result of any PR with the head blocks. Without a saved result, it stands
 * while the gate blocks. A failed read gives false, so a required check never
 * waits. The savepoint keeps that failure from ending the lock's transaction,
 * which would report the posted check as failed.
 */
async function blockStands(
  repo: string,
  headSha: string,
  db: Transaction | Db,
): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const gate = checkGate((await readGate(repo, tx)) ?? DEFAULT_GATE);
      const found = await checkReports(
        await resultsOfHead(repo, headSha, tx),
        tx,
      );
      return found.length > 0
        ? found.some(
            (r) => gateConclusion(r.report.findings, gate) === "failure",
          )
        : gate.mode === "blocking";
    });
  } catch {
    return false;
  }
}

/**
 * Posts the reason that a head gets no review, unless a clean CLI review's
 * check is the head's newest run, or `locks` is given and the head's block
 * stands. Returns whether it wrote a run.
 */
export const postNotReviewed = (
  repo: string,
  headSha: string,
  output: { title: string; summary: string },
  locks?: Transaction | Db,
) => postNeutralCheck(repo, headSha, output, true, locks);

// Whether a PR review of the PR waits or runs. A running review has a record,
// also when its check write failed. A review that waits, or that runs before
// its checkout, has no record yet, and its head's newest run is queued or in
// progress. Its head is one that the PR requested a review of, or the head
// that this push replaced, which GitHub gives, so a request that the channel
// could not record still counts. A request of this head is left to the head's
// own runs, which the caller reads.
async function reviewInFlight(
  repo: string,
  pr: number,
  headSha: string,
  replaced: string | null,
  db: Transaction | Db,
): Promise<boolean> {
  if (await reviewRunning(repo, pr, db)) return true;
  const heads = new Set(await requestedHeads(db, repo, pr));
  if (replaced) heads.add(replaced);
  heads.delete(headSha);
  for (const head of heads) {
    const run = await newestRun(repo, head);
    if (run && run.status !== "completed") return true;
  }
  return false;
}

/**
 * Concludes a head from a clean CLI review of the same tree and base, so the PR
 * review that would repeat it does not run. Returns that review's ID, or null
 * when the PR review runs.
 *
 * `compared` is what this delivery's link of the PR's CLI reviews compared the
 * head as, or null when that link failed or found nothing. Without it, this
 * links first. The reviews come from that tree and merge base, so a review of
 * another base never covers the head.
 *
 * A PR whose last review reported findings keeps its PR review, because only
 * that fix review runs the findings' closing checks and resolves their
 * threads. So does a PR with a review that waits or runs (`reviewInFlight`),
 * because that review can still report findings. `replaced` is the head that
 * the delivery's push replaced, or null. A review saves its result
 * before its run completes, so the read of the findings comes second. Both
 * rules also apply to a head that already has a CLI review's check, such as
 * one that another PR with the same commit got.
 *
 * The run posts only on a head without a run of this check: a queued run waits
 * for its review, and a newer passing run would hide a review's block on the
 * commit. The reads and the write hold the PR's send lock and then the head's
 * lock, which each queued run's post holds, also another PR's, and they use
 * their connection. A head whose newest run is already a CLI review's check
 * stays concluded while the review that the check names still qualifies
 * (`cleanCliReviews`), so a later event starts no review. A newer clean review
 * does not replace it. The run concludes under the gate, as a review without
 * findings does. A failed link, read, or write gives null, and so does a
 * missing lock, so a broken CLI path never passes a head.
 */
export async function concludeFromCli(
  repo: string,
  pr: number,
  headSha: string,
  compared?: Comparison | null,
  replaced: string | null = null,
): Promise<string | null> {
  try {
    const head =
      compared === undefined ? await linkCliReviews(repo, pr) : compared;
    if (head?.headSha !== headSha) return null;
    const clean = async (db?: Transaction | Db) => {
      const current = await currentConfiguration(repo, db);
      return cleanCliReviews(await cliReviewsOf(repo, head, db), current);
    };
    // Most heads have no clean CLI review, and they take no lock.
    if ((await clean()).length === 0) return null;
    return await inOrder(
      repo,
      pr,
      async (db, locked) => {
        if (!locked) return null;
        if (await reviewInFlight(repo, pr, headSha, replaced, db)) return null;
        if (followsFindings(await reviewedHeads(repo, pr, db))) return null;
        const runs = await runsOnHead(repo, headSha);
        const newest = newestOf(runs);
        // The last read before the write, so a CLI review of the tree and base
        // that started, or a configuration that changed, while the delivery
        // waited keeps the PR review.
        const reviews = await clean(db);
        if (newest) {
          const concluded = cliReviewOf(newest);
          return concluded !== null && reviews.includes(concluded)
            ? concluded
            : null;
        }
        // A full page can leave out a run of this check, so it shows no
        // absence.
        if (runs.length === RUNS_PAGE) return null;
        const [review] = reviews;
        if (!review) return null;
        const gate = checkGate((await readGate(repo, db)) ?? DEFAULT_GATE);
        const verdict = verdictText(5, []);
        await githubWrite("POST", `/repos/${repo}/check-runs`, {
          name: CHECK_NAME,
          head_sha: headSha,
          status: "completed",
          conclusion: gateConclusion([], gate),
          completed_at: new Date().toISOString(),
          external_id: `${CLI_REVIEW}${review}`,
          output: {
            title: `${verdict} · CLI review`,
            summary: [
              `**\`${headSha.slice(0, 7)}\` · ${verdict}**`,
              "",
              `A CLI review of the same files and the same base found no defect, so this head got no second review. [CLI review](${cliReviewUrl(review)}): what the change does, the Done-when items, and the commands.`,
              "",
              gateLine(0, gate),
              "",
              `A PR comment that names @${BOT_NAME} starts a PR review of this head.`,
            ].join("\n"),
          },
        });
        return review;
      },
      headSha,
    );
  } catch (error) {
    logLine("warn", "cli.check_unposted", {
      repository: repo,
      pullRequest: pr,
      headSha,
      ...errorFields(error),
    });
    return null;
  }
}

/**
 * Concludes each review's check run from its record: the saved result, each
 * finding's dismissal, and the repository's gate now. A review without a saved
 * result or a check run is left out. A failed update is logged and counted,
 * and the other reviews continue. A failed update of the head's newer run is
 * counted too, and the review's own run keeps its conclusion. Returns each
 * review whose check it concluded.
 */
export async function updateChecks(reviewIds: readonly string[]): Promise<{
  updated: { reviewId: string; headSha: string; conclusion: Conclusion }[];
  failed: number;
}> {
  const updated = [];
  let failed = 0;
  for (const review of await checkReports(reviewIds)) {
    const { repo, report } = review;
    let hiddenFailed = false;
    try {
      // The gate is read under the lock, on the lock's connection, so a write
      // that follows an admin change always concludes under the new gate. A
      // newer run that no review owns takes the conclusion too (hiddenRun).
      const conclusion = await writeCheck(review, async (record, tx) => {
        const gate = checkGate((await readGate(repo, tx)) ?? DEFAULT_GATE);
        const output = checkOutput(
          record.report,
          record.reviewerModel,
          record.costUsd,
          gate,
        );
        await finishCheck(repo, record.checkRunId, output);
        try {
          const hidden = await hiddenRun(record, report.headSha, gate, tx);
          if (hidden !== null) await finishCheck(repo, hidden, output);
        } catch (error) {
          hiddenFailed = true;
          logLine("warn", "github.check_unfinished", {
            repository: repo,
            pullRequest: review.pr,
            headSha: report.headSha,
            ...errorFields(error),
          });
        }
        return output.conclusion;
      });
      if (hiddenFailed) failed++;
      if (conclusion) {
        updated.push({
          reviewId: review.id,
          headSha: report.headSha,
          conclusion,
        });
      }
    } catch (error) {
      failed++;
      logLine("warn", "github.check_unfinished", {
        repository: repo,
        pullRequest: review.pr,
        headSha: report.headSha,
        ...errorFields(error),
      });
    }
  }
  return { updated, failed };
}

/**
 * Concludes the head's latest review again after a run that no review owns
 * completed on the head: a re-review that the channel could not send, or that
 * ended before checkout_pr. That run takes the review's conclusion
 * (hiddenRun), so a failed re-review keeps the earlier review's block. A
 * failure is logged.
 */
export async function concludeHead(repo: string, headSha: string) {
  try {
    const [latest] = await latestReviewsOf(repo, [headSha]);
    if (latest) await updateChecks([latest.id]);
  } catch (error) {
    logLine("warn", "github.check_unfinished", {
      repository: repo,
      headSha,
      ...errorFields(error),
    });
  }
}

/**
 * Concludes the check on each open PR's head again after a gate change, so a
 * gate turned off unblocks the PRs that it blocked, and a gate turned on
 * blocks the open PRs whose reviews have blocking findings. When reviews are
 * off or paused, each open head without a concluded review, such as one whose
 * review never finished, gets a passing check, so a broken reviewer never
 * blocks a merge. Returns the heads whose check it updated or posted.
 */
export async function updateOpenChecks(
  repo: string,
): Promise<{ updated: string[]; failed: number }> {
  const heads = await openHeads(repo);
  const latest = await latestReviewsOf(
    repo,
    heads.map((h) => h.headSha),
  );
  const checks = await updateChecks(latest.map((r) => r.id));
  const updated = checks.updated.map((c) => c.headSha);
  let { failed } = checks;
  const skip = (await readGate(repo))?.skip;
  if (skip !== "off" && skip !== "paused") return { updated, failed };
  for (const { pr, headSha: head } of heads) {
    if (updated.includes(head)) continue;
    // A running review's own check run takes the reason, so its result later
    // replaces it on that run. A newer run would hide the result, because
    // GitHub reads the latest check run of a name. A review that the channel
    // queued after that run, such as after a failed review, has the newest
    // run, so it passes too. The writes hold the PR's lock, as a review's
    // conclusion does, and read the gate again. So a review that concluded
    // since, and a later admin change, keep their checks.
    const review = latest.find((r) => r.headSha === head);
    try {
      const wrote = await underPrLock(repo, pr, async (tx) => {
        const now = (await readGate(repo, tx))?.skip;
        if (now !== "off" && now !== "paused") return false;
        if (review && (await checkReports([review.id], tx)).length > 0) {
          return false;
        }
        const output = unreviewed(now);
        if (review?.checkRunId) {
          await finishCheck(repo, review.checkRunId, {
            conclusion: "neutral",
            ...output,
          });
          await finishQueued(repo, head, output);
          return true;
        }
        return postNotReviewed(repo, head, output);
      });
      if (wrote) updated.push(head);
    } catch (error) {
      failed++;
      logLine("warn", "github.check_unstarted", {
        repository: repo,
        headSha: head,
        ...errorFields(error),
      });
    }
  }
  return { updated, failed };
}

// The PR's changed files, each with the lines that its diff shows.
async function prFiles(repo: string, pr: number) {
  // GitHub lists at most 3,000 files.
  const files = await githubPages<{ filename: string; patch?: string }>(
    `/repos/${repo}/pulls/${pr}/files`,
    30,
  );
  return new Map(files.map((f) => [f.filename, diffLines(f.patch)]));
}

/**
 * Posts one PR review on the reviewed head, with an inline thread for each new
 * finding on a line that the diff shows. A new finding elsewhere in a changed
 * file gets a file-level thread, which GitHub posts as its own comment. `open`
 * maps a finding's number to the first comment of its earlier, unresolved
 * thread, so the repeat gets no new thread, and `refs` maps it to the finding's
 * reference. At most `threadLimit` findings, in report order, get a new thread,
 * and the review's body gives the others in full. After the review posts, each
 * later write fails on its own, so the threads already posted are still
 * returned with each finding's number, with the count of failed writes.
 */
export async function postReview(input: {
  repo: string;
  pr: number;
  result: ReviewResult;
  open: ReadonlyMap<number, number>;
  refs?: ReadonlyMap<number, number>;
  records?: ReviewRecords;
  threadLimit: number;
}): Promise<{
  reviewId: number;
  threads: Map<number, number>;
  failed: number;
}> {
  const { repo, pr, result, open, refs = new Map(), threadLimit } = input;
  const { records } = input;
  const localReports = await cliPrReport(repo, pr, result.headSha).catch(
    () => "",
  );
  const files = await prFiles(repo, pr);
  const where = new Map<number, "line" | "file" | "summary" | number>();
  let newThreads = 0;
  result.findings.forEach((f, i) => {
    let at = open.get(i + 1) ?? placement(f.location, files);
    if (at === "line" || at === "file") {
      if (newThreads < threadLimit) newThreads++;
      else at = "summary";
    }
    where.set(i + 1, at);
  });
  const threads = new Map(open);
  const inline = result.findings.flatMap((f, i) => {
    if (where.get(i + 1) !== "line") return [];
    const { file, line } = parseLocation(f.location);
    return [
      {
        number: i + 1,
        path: file,
        line,
        body: findingBody(f, result.headSha, refs.get(i + 1)),
      },
    ];
  });

  const post = (comments: typeof inline) =>
    githubWrite<{ id: number }>("POST", `/repos/${repo}/pulls/${pr}/reviews`, {
      commit_id: result.headSha,
      event: "COMMENT",
      body: fittedReviewBody(
        result,
        repo,
        pr,
        where,
        refs,
        localReports,
        records,
      ),
      comments: comments.map(({ path, line, body }) => ({
        path,
        line,
        side: "RIGHT",
        body,
      })),
    });
  let review: { id: number };
  try {
    review = await post(inline);
  } catch (error) {
    // GitHub refuses the whole review when it cannot place one inline comment.
    // The review then goes without them, and each gets a file-level thread.
    if (!(error instanceof GitHubWriteError) || error.status !== 422) {
      throw error;
    }
    for (const c of inline) where.set(c.number, "file");
    inline.length = 0;
    review = await post([]);
  }

  let failed = 0;
  if (inline.length > 0) {
    try {
      const posted = await githubJson<{ id: number; body: string }[]>(
        `/repos/${repo}/pulls/${pr}/reviews/${review.id}/comments?per_page=100`,
      );
      for (const c of inline) {
        const match = posted.find((p) => p.body === c.body);
        if (match) threads.set(c.number, match.id);
        else failed++;
      }
    } catch {
      failed += inline.length;
    }
  }
  for (const [i, f] of result.findings.entries()) {
    if (where.get(i + 1) !== "file") continue;
    try {
      const comment = await githubWrite<{ id: number }>(
        "POST",
        `/repos/${repo}/pulls/${pr}/comments`,
        {
          commit_id: result.headSha,
          path: parseLocation(f.location).file,
          subject_type: "file",
          body: findingBody(f, result.headSha, refs.get(i + 1)),
        },
      );
      threads.set(i + 1, comment.id);
    } catch {
      failed++;
    }
  }
  return { reviewId: review.id, threads, failed };
}

export interface Thread {
  id: string;
  resolved: boolean;
  resolvedBy?: string | null;
  // The login of the thread's first comment, without GitHub's `[bot]` suffix.
  author: string;
  // Each later comment by a person or by this agent, oldest first, up to the
  // newest 100. `agent` marks the agent's own answers, which never settle a
  // finding.
  replies: (Reply & { agent: boolean })[];
}

interface Comment {
  databaseId: number;
  author: { login: string; __typename: string } | null;
  body: string;
  createdAt: string;
}

// A comment's author login, without GitHub's `[bot]` suffix.
const login = (c: Comment) => (c.author?.login ?? "").replace(/\[bot\]$/, "");

/** The PR's review threads, by the database ID of each thread's first comment. */
export async function prThreads(
  repo: string,
  pr: number,
): Promise<Map<number, Thread>> {
  const [owner, name] = repo.split("/");
  const threads = new Map<number, Thread>();
  let after: string | null = null;
  do {
    const data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: {
              id: string;
              isResolved: boolean;
              resolvedBy: { login: string } | null;
              first: { nodes: Comment[] };
              newest: { nodes: Comment[] };
            }[];
          };
        };
      };
    } = await githubGraphql(
      repo,
      `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $pr) {
            reviewThreads(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                isResolved
                resolvedBy { login }
                first: comments(first: 1) {
                  nodes { databaseId author { login __typename } body createdAt }
                }
                newest: comments(last: 100) {
                  nodes { databaseId author { login __typename } body createdAt }
                }
              }
            }
          }
        }
      }`,
      { owner, name, pr, after },
    );
    const page = data.repository.pullRequest.reviewThreads;
    for (const t of page.nodes) {
      const [first] = t.first.nodes;
      if (!first) continue;
      threads.set(first.databaseId, {
        id: t.id,
        resolved: t.isResolved,
        resolvedBy: t.resolvedBy?.login ?? null,
        author: login(first),
        replies: t.newest.nodes
          .filter(
            (c) =>
              c.databaseId !== first.databaseId &&
              (c.author?.__typename === "User" || login(c) === BOT_NAME),
          )
          .map((c) => ({
            author: c.author?.login ?? "",
            at: c.createdAt,
            body: c.body,
            agent: login(c) === BOT_NAME,
          })),
      });
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return threads;
}

/**
 * Resolves each unresolved thread whose first comment is in `rootCommentIds`,
 * only when the agent opened it, so the agent never resolves a person's or
 * another bot's thread. Reads the PR's threads once. Returns the first comment
 * of each thread that it resolved.
 */
export async function resolveThreads(
  repo: string,
  pr: number,
  rootCommentIds: readonly number[],
): Promise<number[]> {
  if (rootCommentIds.length === 0) return [];
  const threads = await prThreads(repo, pr);
  const resolved: number[] = [];
  for (const rootCommentId of new Set(rootCommentIds)) {
    const thread = threads.get(rootCommentId);
    if (!thread || thread.author !== BOT_NAME || thread.resolved) continue;
    await githubGraphql(
      repo,
      `mutation($id: ID!) {
        resolveReviewThread(input: { threadId: $id }) { thread { isResolved } }
      }`,
      { id: thread.id },
    );
    resolved.push(rootCommentId);
  }
  return resolved;
}
