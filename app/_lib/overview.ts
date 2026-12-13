import {
  REVIEW_STAGES,
  type ReviewStage,
  type StageEvent,
} from "../../agent/lib/db/schema";
import { secondsBetween } from "./format";

export interface OverviewReview {
  id: string;
  status: string;
  reviewerModel: string;
  authorAgent: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  costUsd: number | null;
  stageEvents: StageEvent[] | null;
}

export interface OverviewFinding {
  id: string;
  reviewId: string;
  firstFindingId: string;
  status: string;
  dismissed: boolean;
}

export interface Summary {
  key: string;
  reviews: number;
  costUsd: number;
  // Reviews whose cost AI Gateway has not reported.
  unpriced: number;
  medianSeconds: number | null;
  // Distinct defects: each first_finding_id once.
  defects: number;
  fixed: number;
  dismissed: number;
  escaped: number;
}

export type Outcome = "dismissed" | "escaped" | "fixed" | "open";

/**
 * One outcome for each defect, and the review of its first finding when the
 * findings include it. A dismissal wins, because a person decided it. An
 * escape outranks a fix, because the defect reached main.
 */
export function defectOutcomes(
  findings: readonly OverviewFinding[],
): Map<string, { outcome: Outcome; firstReviewId: string | null }> {
  const defects = new Map<
    string,
    { outcome: Outcome; firstReviewId: string | null }
  >();
  const rank: Outcome[] = ["open", "fixed", "escaped", "dismissed"];
  for (const f of findings) {
    const outcome: Outcome = f.dismissed
      ? "dismissed"
      : f.status === "escaped" || f.status === "fixed"
        ? f.status
        : "open";
    const defect = defects.get(f.firstFindingId) ?? {
      outcome,
      firstReviewId: null,
    };
    if (f.id === f.firstFindingId) defect.firstReviewId = f.reviewId;
    if (rank.indexOf(outcome) > rank.indexOf(defect.outcome)) {
      defect.outcome = outcome;
    }
    defects.set(f.firstFindingId, defect);
  }
  return defects;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Totals for each group of reviews, most reviews first. A defect counts once,
 * for the review of its first finding, so a defect repeated over several heads
 * counts once. A defect whose first finding came before these reviews counts
 * for no group. The median duration covers completed reviews.
 */
export function summarize(
  reviews: readonly OverviewReview[],
  findings: readonly OverviewFinding[],
  keyOf: (review: OverviewReview) => string,
): Summary[] {
  const byId = new Map(reviews.map((r) => [r.id, r]));
  const groups = new Map<string, Summary & { durations: number[] }>();
  for (const review of reviews) {
    const key = keyOf(review);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        reviews: 0,
        costUsd: 0,
        unpriced: 0,
        medianSeconds: null,
        defects: 0,
        fixed: 0,
        dismissed: 0,
        escaped: 0,
        durations: [],
      };
      groups.set(key, group);
    }
    group.reviews++;
    if (review.costUsd === null) group.unpriced++;
    else group.costUsd += review.costUsd;
    const seconds = secondsBetween(review.startedAt, review.finishedAt);
    if (review.status === "completed" && seconds !== null) {
      group.durations.push(seconds);
    }
  }
  for (const { outcome, firstReviewId } of defectOutcomes(findings).values()) {
    const first = firstReviewId === null ? undefined : byId.get(firstReviewId);
    if (!first) continue;
    const group = groups.get(keyOf(first));
    if (!group) continue;
    group.defects++;
    if (outcome !== "open") group[outcome]++;
  }
  return [...groups.values()]
    .map(({ durations, ...summary }) => ({
      ...summary,
      medianSeconds: median(durations),
    }))
    .sort((a, b) => b.reviews - a.reviews || a.key.localeCompare(b.key));
}

export interface StageTimes {
  completed: number;
  // Completed reviews with a stage record.
  recorded: number;
  // Each stage counts the recorded reviews that entered it.
  stages: {
    stage: ReviewStage;
    reviews: number;
    medianSeconds: number | null;
  }[];
  // Turn start to finish, so queue time stays out of it.
  runningMedianSeconds: number | null;
}

// A stage entered twice, as when a push joins the turn, sums its intervals.
function secondsByStage(events: StageEvent[], finishedAt: Date) {
  const seconds = new Map<ReviewStage, number>();
  events.forEach(({ stage, at }, i) => {
    const end = events[i + 1]?.at ?? finishedAt.toISOString();
    const spent = (Date.parse(end) - Date.parse(at)) / 1000;
    seconds.set(stage, (seconds.get(stage) ?? 0) + spent);
  });
  return seconds;
}

/** The defects that each review first found, and its seconds in each stage. */
export function reviewResults<T extends OverviewReview>(
  reviews: readonly T[],
  findings: readonly OverviewFinding[],
) {
  const summaries = new Map(
    summarize(reviews, findings, (r) => r.id).map((s) => [s.key, s]),
  );
  return reviews.map((review) => ({
    review,
    summary: summaries.get(review.id),
    stages:
      review.stageEvents && review.finishedAt
        ? secondsByStage(review.stageEvents, review.finishedAt)
        : new Map<ReviewStage, number>(),
  }));
}

/**
 * The median time in each stage of completed reviews, from the events
 * that each review recorded. A review without a stage record counts only in
 * `completed`, so the page can say how much it leaves out.
 */
export function stageTimes(reviews: readonly OverviewReview[]): StageTimes {
  const completed = reviews.filter((r) => r.status === "completed");
  const recorded = completed.flatMap((r) =>
    r.stageEvents && r.finishedAt
      ? [{ ...r, finishedAt: r.finishedAt, stageEvents: r.stageEvents }]
      : [],
  );
  const perReview = recorded.map((r) =>
    secondsByStage(r.stageEvents, r.finishedAt),
  );
  return {
    completed: completed.length,
    recorded: recorded.length,
    stages: REVIEW_STAGES.map((stage) => {
      const spent = perReview.flatMap((s) => s.get(stage) ?? []);
      return { stage, reviews: spent.length, medianSeconds: median(spent) };
    }),
    runningMedianSeconds: median(
      recorded.map(
        (r) => (r.finishedAt.getTime() - r.startedAt.getTime()) / 1000,
      ),
    ),
  };
}
