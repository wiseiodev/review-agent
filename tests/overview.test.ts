import { describe, expect, it } from "vitest";
import {
  type OverviewFinding,
  type OverviewReview,
  reviewResults,
  stageTimes,
  summarize,
} from "../app/_lib/overview";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 3, 12, minute));

const review = (
  id: string,
  overrides: Partial<OverviewReview> = {},
): OverviewReview => ({
  id,
  status: "completed",
  reviewerModel: "openai/gpt-6.1-terra",
  authorAgent: "Claude Code",
  startedAt: at(0),
  finishedAt: at(4),
  costUsd: 0.5,
  stageEvents: null,
  ...overrides,
});

// A finding whose id is its defect's id is the defect's first finding.
const finding = (
  id: string,
  reviewId: string,
  firstFindingId: string,
  status = "open",
  dismissed = false,
): OverviewFinding => ({ id, reviewId, firstFindingId, status, dismissed });

describe("reviewResults", () => {
  it("gives each review the outcomes of its defects and its stage times", () => {
    const reviews = [
      review("r1", {
        stageEvents: [
          { stage: "queued", at: at(-2).toISOString() },
          { stage: "preparing", at: at(0).toISOString() },
          { stage: "reviewing", at: at(1).toISOString() },
        ],
      }),
      review("r2", { startedAt: at(10), finishedAt: at(12) }),
    ];
    const [first, second] = reviewResults(reviews, [
      finding("d1", "r1", "d1", "superseded"),
      finding("d1-2", "r2", "d1", "fixed"),
      finding("d2", "r1", "d2"),
    ]);
    expect(first.summary).toMatchObject({ defects: 2, fixed: 1 });
    expect(Object.fromEntries(first.stages)).toEqual({
      queued: 120,
      preparing: 60,
      reviewing: 180,
    });
    expect(second.summary).toMatchObject({ defects: 0, fixed: 0 });
    expect(second.stages.size).toBe(0);
  });
});

describe("summarize", () => {
  it("counts a defect repeated over two heads once, by its final outcome", () => {
    const reviews = [review("r1"), review("r2", { startedAt: at(10) })];
    const findings = [
      finding("d1", "r1", "d1", "superseded"),
      finding("d1-2", "r2", "d1", "fixed"),
      finding("d2", "r1", "d2", "superseded"),
      finding("d2-2", "r2", "d2", "open", true),
      finding("d3", "r2", "d3", "escaped"),
      finding("d4", "r2", "d4"),
    ];
    const [all] = summarize(reviews, findings, () => "all");
    expect(all).toMatchObject({
      reviews: 2,
      costUsd: 1,
      defects: 4,
      fixed: 1,
      dismissed: 1,
      escaped: 1,
    });
  });

  it("gives a defect to the group of the review that first found it", () => {
    const reviews = [
      review("terra", { startedAt: at(0) }),
      review("claude", {
        startedAt: at(10),
        reviewerModel: "anthropic/claude-sonnet-5.5",
      }),
    ];
    const findings = [
      finding("d1-2", "claude", "d1", "fixed"),
      finding("d1", "terra", "d1", "superseded"),
    ];
    const groups = summarize(reviews, findings, (r) => r.reviewerModel);
    expect(groups.find((g) => g.key === "openai/gpt-6.1-terra")).toMatchObject({
      defects: 1,
      fixed: 1,
    });
    expect(
      groups.find((g) => g.key === "anthropic/claude-sonnet-5.5"),
    ).toMatchObject({ defects: 0 });
  });

  it("gives a defect first found before these reviews to no group", () => {
    const reviews = [
      review("claude", { reviewerModel: "anthropic/claude-sonnet-5.5" }),
    ];
    const findings = [finding("d1-2", "claude", "d1", "fixed")];
    const [claude] = summarize(reviews, findings, (r) => r.reviewerModel);
    expect(claude).toMatchObject({ reviews: 1, defects: 0, fixed: 0 });
  });

  it("takes the median time of completed reviews and counts unpriced ones", () => {
    const reviews = [
      review("a", { finishedAt: at(2) }),
      review("b", { finishedAt: at(4) }),
      review("c", { finishedAt: at(10) }),
      review("d", { status: "failed", finishedAt: at(59), costUsd: null }),
    ];
    const [all] = summarize(reviews, [], () => "all");
    expect(all.medianSeconds).toBe(240);
    expect(all.costUsd).toBe(1.5);
    expect(all.unpriced).toBe(1);
  });
});

describe("stageTimes", () => {
  const event = (stage: string, minute: number) =>
    ({ stage, at: at(minute).toISOString() }) as never;

  it("separates queue time from each running stage", () => {
    const reviews = [
      review("a", {
        startedAt: at(2),
        finishedAt: at(12),
        stageEvents: [
          event("queued", 0),
          event("preparing", 2),
          event("reviewing", 3),
          event("verifying", 8),
          event("publishing", 11),
        ],
      }),
    ];
    const times = stageTimes(reviews);
    expect(times.stages).toEqual([
      { stage: "queued", reviews: 1, medianSeconds: 120 },
      { stage: "preparing", reviews: 1, medianSeconds: 60 },
      { stage: "reviewing", reviews: 1, medianSeconds: 300 },
      { stage: "verifying", reviews: 1, medianSeconds: 180 },
      { stage: "publishing", reviews: 1, medianSeconds: 60 },
    ]);
    // Queue time stays out of the reviewer's own time.
    expect(times.runningMedianSeconds).toBe(600);
  });

  it("sums a stage that a joined push entered twice", () => {
    const [, , reviewing] = stageTimes([
      review("a", {
        finishedAt: at(10),
        stageEvents: [
          event("preparing", 0),
          event("reviewing", 1),
          event("verifying", 3),
          event("reviewing", 6),
          event("publishing", 9),
        ],
      }),
    ]).stages;
    expect(reviewing?.medianSeconds).toBe(300);
  });

  it("counts only the reviews that recorded a stage", () => {
    const times = stageTimes([
      review("before-stages"),
      review("failed", {
        status: "failed",
        stageEvents: [event("preparing", 0)],
      }),
      review("no-queue-or-checks", {
        stageEvents: [event("preparing", 0), event("reviewing", 1)],
      }),
    ]);
    expect(times).toMatchObject({ completed: 2, recorded: 1 });
    expect(times.stages[0]).toEqual({
      stage: "queued",
      reviews: 0,
      medianSeconds: null,
    });
    expect(times.stages[3]).toMatchObject({ stage: "verifying", reviews: 0 });
  });
});
