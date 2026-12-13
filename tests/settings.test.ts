import { describe, expect, it, vi } from "vitest";
import { unreviewed } from "../agent/lib/publish";
import {
  DEFAULT_GATE,
  gateFor,
  OPEN_REVIEW_ACTION,
  pullRequestTriggers,
  skipReason,
  turnReviews,
  unreviewedReason,
  withReviewLimit,
} from "../agent/lib/settings";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), usageCost: vi.fn() }));
vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/cost", async (original) => ({
  ...(await original<typeof import("../agent/lib/cost")>()),
  usageCost: mocks.usageCost,
}));

// A database whose settings read gives these rows, or fails.
const settingsRead = (rows: unknown[] | Error) =>
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        where: async () => {
          if (rows instanceof Error) throw rows;
          return rows;
        },
      }),
    }),
  });

const webSettings = {
  repo: "acme/web",
  enabled: true,
  triggerPolicy: "mentions",
  gateMode: "advisory",
  blockSeverity: "high",
  monthlyBudgetUsd: null,
  prReviewLimit: 5,
};

describe("gateFor", () => {
  it("reviews an enrolled repository under its settings and no other repository", async () => {
    settingsRead([webSettings]);
    expect(await gateFor("acme/web")).toEqual({
      ...DEFAULT_GATE,
      policy: "mentions",
      prReviewLimit: 5,
    });

    settingsRead([]);
    expect(await gateFor("acme/web")).toBeNull();
  });

  it("includes CLI model costs in the repository monthly limit", async () => {
    const rows = [
      [{ ...webSettings, monthlyBudgetUsd: 10 }],
      [{ spent: 6 }],
      [],
      [{ spent: 4 }],
    ];
    mocks.getDb.mockReturnValue({
      select: () => ({ from: () => ({ where: async () => rows.shift() }) }),
    });
    expect((await gateFor("acme/web"))?.skip).toBe("budget");
  });

  it("holds the monthly budget for unpriced CLI usage and recounts it after recovery", async () => {
    const steps = {
      billed: { model: "openai/gpt-6.1-terra", usage: { inputTokens: 200000 } },
    };
    const saved = vi.fn();
    const setup = (localSpent: number) => {
      const rows = [
        [{ ...webSettings, monthlyBudgetUsd: 10 }],
        [{ spent: 6 }],
        [{ id: "review", steps }],
        [{ spent: localSpent }],
      ];
      mocks.getDb.mockReturnValue({
        select: () => ({ from: () => ({ where: async () => rows.shift() }) }),
        update: () => ({
          set: (value: unknown) => {
            saved(value);
            return { where: async () => undefined };
          },
        }),
      });
    };
    mocks.usageCost.mockResolvedValueOnce(null);
    setup(0);
    expect((await gateFor("acme/web"))?.skip).toBe("budget");
    expect(saved).not.toHaveBeenCalled();
    mocks.usageCost.mockResolvedValueOnce(2);
    setup(2);
    expect((await gateFor("acme/web"))?.skip).toBeNull();
    expect(saved).toHaveBeenCalledWith({ costUsd: 2 });
    expect(mocks.usageCost).toHaveBeenCalledWith(steps);
  });

  it("reviews no repository when the settings cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    settingsRead(new Error("Neon is down"));

    expect(await gateFor("acme/web")).toBeNull();
  });
});

describe("turnReviews", () => {
  // The channel admitted the turn's repository, so a settings outage during
  // the review cannot stop its check and its PR review.
  it("posts on the turn's own repository without a settings read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    settingsRead(new Error("Neon is down"));

    expect(await turnReviews("Acme/Web", "acme/web")).toBe(true);
    expect(await turnReviews("acme/other", "acme/web")).toBe(false);
    expect(await turnReviews("acme/web", null)).toBe(false);
  });

  it("posts on another repository only when it is enrolled", async () => {
    settingsRead([webSettings]);
    expect(await turnReviews("acme/web", null)).toBe(true);

    settingsRead([]);
    expect(await turnReviews("acme/other", "acme/web")).toBe(false);
  });
});

// Eve's parsePullRequestEvent passes the webhook's pull_request object as
// pullRequest.raw, not the whole payload, so the test builds that object.
const pr = (draft: boolean, labels: string[] = []) => ({
  number: 7,
  draft,
  labels: labels.map((name) => ({ name })),
  user: { login: "robin" },
});

describe("pullRequestTriggers", () => {
  it("reviews an opened PR and each push under every_push", () => {
    expect(pullRequestTriggers("every_push", "opened", pr(true))).toBe(true);
    expect(pullRequestTriggers("every_push", "synchronize", pr(false))).toBe(
      true,
    );
    expect(
      pullRequestTriggers("every_push", "ready_for_review", pr(false)),
    ).toBe(false);
    expect(
      pullRequestTriggers("every_push", "labeled", pr(false, ["run-checks"])),
    ).toBe(false);
  });

  it("follows the run-checks label under run_checks", () => {
    expect(pullRequestTriggers("run_checks", "opened", pr(false))).toBe(true);
    expect(pullRequestTriggers("run_checks", "opened", pr(true))).toBe(false);
    expect(
      pullRequestTriggers("run_checks", "ready_for_review", pr(false)),
    ).toBe(true);
    expect(
      pullRequestTriggers("run_checks", "labeled", pr(false, ["run-checks"])),
    ).toBe(true);
    expect(
      pullRequestTriggers("run_checks", "labeled", pr(false, ["bug"])),
    ).toBe(false);
    // Eve does not pass the added label, so a label on a head that already
    // has a review starts none.
    expect(
      pullRequestTriggers(
        "run_checks",
        "labeled",
        pr(false, ["run-checks", "bug"]),
        true,
      ),
    ).toBe(false);
    expect(pullRequestTriggers("run_checks", "synchronize", pr(false))).toBe(
      false,
    );
    expect(
      pullRequestTriggers(
        "run_checks",
        "synchronize",
        pr(true, ["run-checks"]),
      ),
    ).toBe(true);
  });

  it("starts no review from a PR event under mentions", () => {
    for (const action of ["opened", "synchronize", "ready_for_review"]) {
      expect(pullRequestTriggers("mentions", action, pr(false))).toBe(false);
    }
  });
});

describe("skipReason", () => {
  const settings = {
    enabled: true,
    gateMode: "advisory" as const,
    monthlyBudgetUsd: null,
  };

  it("reviews a repository without settings or a budget", () => {
    expect(skipReason(undefined, 1000)).toBeNull();
    expect(skipReason(settings, 1000)).toBeNull();
  });

  it("stops an off or paused repository", () => {
    expect(skipReason({ ...settings, enabled: false }, 0)).toBe("off");
    expect(skipReason({ ...settings, gateMode: "paused" }, 0)).toBe("paused");
  });

  it("stops reviews once the month's cost reaches the budget", () => {
    const budget = { ...settings, monthlyBudgetUsd: 25 };
    expect(skipReason(budget, 24.99)).toBeNull();
    expect(skipReason(budget, 25)).toBe("budget");
    expect(skipReason({ ...settings, monthlyBudgetUsd: 0 }, 0)).toBe("budget");
  });
});

describe("unreviewedReason", () => {
  const gate = (
    policy: "every_push" | "run_checks" | "mentions",
    skip: "off" | "paused" | "budget" | null = null,
  ) => ({
    ...DEFAULT_GATE,
    policy,
    skip,
  });

  it("names the setting that stops the review of a new head", () => {
    expect(
      unreviewedReason(gate("every_push", "paused"), "synchronize", pr(false)),
    ).toBe("paused");
    expect(
      unreviewedReason(gate("every_push", "budget"), "opened", pr(true)),
    ).toBe("budget");
    expect(
      unreviewedReason(
        gate("run_checks", "off"),
        "synchronize",
        pr(false, ["run-checks"]),
      ),
    ).toBe("off");
  });

  it("names the setting that stops the review a label or a ready PR starts", () => {
    // A push without the label left the head without a check.
    expect(
      unreviewedReason(
        gate("run_checks", "paused"),
        "labeled",
        pr(false, ["run-checks"]),
      ),
    ).toBe("paused");
    expect(
      unreviewedReason(
        gate("run_checks", "budget"),
        "ready_for_review",
        pr(false),
      ),
    ).toBe("budget");
  });

  it("gives no reason when the head gets a review or keeps its check", () => {
    expect(
      unreviewedReason(gate("every_push"), "synchronize", pr(false)),
    ).toBeNull();
    // Under every_push, the head's push gave it a check.
    expect(
      unreviewedReason(
        gate("every_push", "paused"),
        "labeled",
        pr(false, ["run-checks"]),
      ),
    ).toBeNull();
    // The head's review gave it a check, which may block.
    expect(
      unreviewedReason(
        gate("run_checks", "paused"),
        "labeled",
        pr(false, ["run-checks"]),
        true,
      ),
    ).toBeNull();
    expect(
      unreviewedReason(
        gate("run_checks", "budget"),
        "ready_for_review",
        pr(false),
        true,
      ),
    ).toBeNull();
  });

  it("leaves a head without run-checks unchecked until the label starts its review", () => {
    expect(
      unreviewedReason(gate("run_checks"), "synchronize", pr(false)),
    ).toBeNull();
    expect(
      unreviewedReason(gate("run_checks", "paused"), "synchronize", pr(false)),
    ).toBeNull();
    expect(
      unreviewedReason(gate("run_checks", "paused"), "opened", pr(true)),
    ).toBeNull();
  });

  it("passes each new head under mentions, which reviews no PR event", () => {
    expect(unreviewedReason(gate("mentions"), "opened", pr(false))).toBe(
      "mentions",
    );
    expect(
      unreviewedReason(gate("mentions", "budget"), "synchronize", pr(false)),
    ).toBe("budget");
  });
});

// The admin's request starts a review under every policy, as a comment does.
describe("the admin's request for a review of an open PR", () => {
  it("starts a review under every policy", () => {
    for (const policy of ["every_push", "run_checks", "mentions"] as const) {
      expect(pullRequestTriggers(policy, OPEN_REVIEW_ACTION, {})).toBe(true);
    }
  });
});

describe("withReviewLimit", () => {
  const gate = { ...DEFAULT_GATE, prReviewLimit: 5 };
  const count = (n: number) => vi.fn(async () => n);

  it("stops a push once the PR has its limit of reviews, and names the limit", async () => {
    const limited = await withReviewLimit(
      gate,
      "synchronize",
      pr(false),
      count(5),
    );
    expect(limited.skip).toBe("limit");
    expect(unreviewedReason(limited, "synchronize", pr(false))).toBe("limit");
    // A push back to a reviewed head keeps that review's check.
    expect(
      unreviewedReason(limited, "synchronize", pr(false), true),
    ).toBeNull();
    const check = unreviewed("limit", 5);
    expect(check.title).toBe("Not reviewed: limit");
    expect(check.summary).toContain("This PR had 5 reviews");
    expect(check.summary).toContain("@review-agent starts another review");
  });

  it("reviews below the limit, without a limit, and when the count fails", async () => {
    expect(
      (await withReviewLimit(gate, "synchronize", pr(false), count(4))).skip,
    ).toBeNull();
    const unlimited = count(9);
    expect(
      (
        await withReviewLimit(
          { ...gate, prReviewLimit: null },
          "synchronize",
          pr(false),
          unlimited,
        )
      ).skip,
    ).toBeNull();
    expect(unlimited).not.toHaveBeenCalled();
    expect(
      (
        await withReviewLimit(gate, "synchronize", pr(false), async () => {
          throw new Error("read failed");
        })
      ).skip,
    ).toBeNull();
  });

  it("leaves events that start no automatic review of a new head alone", async () => {
    const reads = count(9);
    const runChecks = { ...gate, policy: "run_checks" as const };
    for (const [g, action] of [
      [runChecks, "labeled"],
      [runChecks, "synchronize"],
      [{ ...gate, policy: "mentions" as const }, "synchronize"],
      [{ ...gate, skip: "paused" as const }, "synchronize"],
    ] as const) {
      expect(await withReviewLimit(g, action, pr(false), reads)).toBe(g);
    }
    expect(reads).not.toHaveBeenCalled();
  });
});
