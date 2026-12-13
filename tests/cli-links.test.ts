import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cliPrReport,
  cliReviewLinks,
  eligiblePredecessor,
  linkCliReviews,
  linkOpenCliReviews,
} from "../agent/lib/cli-reviews";
import { cliReviewPrs, cliReviews } from "../agent/lib/db/schema";
import { githubJson } from "../agent/lib/github";

it("allows a changed local tree to use the same actor's verified predecessor only", () => {
  const snapshot = {
    repo: "owner/repo",
    baseSha: "base",
    branch: "feature",
    mode: "staged",
  };
  const result = { headSha: "reviewed" } as NonNullable<
    typeof cliReviews.$inferSelect.result
  >;
  const prior = {
    ...snapshot,
    status: "completed" as const,
    actor: "writer",
    result,
  };
  expect(eligiblePredecessor(prior, "writer", snapshot)).toBe(prior);
  for (const field of ["repo", "baseSha", "branch", "mode"] as const) {
    expect(
      eligiblePredecessor(prior, "writer", { ...snapshot, [field]: "another" }),
    ).toBeNull();
  }
  expect(eligiblePredecessor(prior, "someone-else", snapshot)).toBeNull();
  expect(
    eligiblePredecessor({ ...prior, result: null }, "writer", snapshot),
  ).toBeNull();
  expect(
    eligiblePredecessor({ ...prior, status: "failed" }, "writer", snapshot),
  ).toBeNull();
});

const data = vi.hoisted(() => ({
  reviews: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  headRepo: "acme/review-agent",
  head: "h".repeat(40),
  branch: "feature",
  base: "b".repeat(40),
  tree: "t".repeat(40),
  unread: false,
}));
vi.mock("../agent/lib/github", () => ({
  githubJson: vi.fn(async (path: string) => {
    if (data.unread) throw new Error("GitHub unavailable");
    if (path.includes("/pulls/"))
      return {
        head: {
          sha: data.head,
          ref: data.branch,
          repo: { full_name: data.headRepo },
        },
        base: { sha: data.base },
      };
    if (path.includes("/git/commits/")) return { tree: { sha: data.tree } };
    if (path.includes("/compare/"))
      return { merge_base_commit: { sha: data.base } };
    throw new Error("Unexpected GitHub read");
  }),
}));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: (fields?: Record<string, unknown>) => {
      let table: unknown;
      let joined = false;
      const query = {
        from: (value: unknown) => {
          table = value;
          return query;
        },
        innerJoin: () => {
          joined = true;
          return query;
        },
        where: () => {
          const result = Promise.resolve(
            joined
              ? data.links.map((link) => ({
                  ...link,
                  id: link.reviewId,
                  head: link.headSha,
                  status: "completed",
                  score: { score: 5 },
                }))
              : table === cliReviews
                ? data.reviews
                : fields
                  ? data.links.map((link) => ({ id: link.reviewId }))
                  : data.links,
          );
          return Object.assign(result, {
            orderBy: () => ({ limit: () => result }),
          });
        },
      };
      return query;
    },
    insert: (table: unknown) => ({
      values: (value: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => {
          expect(table).toBe(cliReviewPrs);
          const index = data.links.findIndex(
            (link) => link.reviewId === value.reviewId && link.pr === value.pr,
          );
          if (index < 0) data.links.push(value);
          else data.links[index] = value;
        },
      }),
    }),
  }),
}));
beforeEach(() => {
  data.base = "b".repeat(40);
  data.reviews = [
    {
      id: "local-1",
      repo: "acme/review-agent",
      branch: "feature",
      baseSha: data.base,
      treeSha: data.tree,
      mode: "working",
    },
  ];
  data.links = [];
  data.headRepo = "acme/review-agent";
  data.head = "h".repeat(40);
  data.unread = false;
});

describe("CLI review PR links", () => {
  it("links a matching uncommitted snapshot when its eventual PR opens, and updates coverage after a push", async () => {
    // The PR check reads CLI reviews by what the link compared.
    expect(await linkCliReviews("acme/review-agent", 42)).toEqual({
      headSha: data.head,
      treeSha: data.tree,
      baseSha: data.base,
    });
    expect(data.links).toEqual([
      expect.objectContaining({ reviewId: "local-1", pr: 42, exact: true }),
    ]);
    data.reviews[0].treeSha = "different-tree";
    data.head = "n".repeat(40);
    await linkCliReviews("acme/review-agent", 42);
    expect(data.links).toHaveLength(1);
    expect(data.links[0]).toMatchObject({ exact: false, headSha: data.head });
  });
  it("links every earlier snapshot without presenting a different base or staged scope as exact coverage", async () => {
    data.reviews.push(
      { ...data.reviews[0], id: "older", baseSha: "old-base" },
      { ...data.reviews[0], id: "staged", mode: "staged" },
    );
    await linkCliReviews("acme/review-agent", 42);
    expect(data.links.map((link) => [link.reviewId, link.exact])).toEqual([
      ["local-1", true],
      ["older", false],
      ["staged", false],
    ]);
  });
  it("does not associate a fork merely because its branch has the same name", async () => {
    data.headRepo = "another-owner/review-agent";
    expect(await linkCliReviews("acme/review-agent", 42)).toBeNull();
    expect(data.links).toEqual([]);
  });

  it("links the review sequence after a branch rename when its final snapshot matches the PR", async () => {
    data.reviews[0].branch = "before-rename";
    data.reviews.push(
      { ...data.reviews[0], id: "earlier-snapshot", treeSha: "old-tree" },
      {
        ...data.reviews[0],
        id: "unrelated",
        branch: "another-branch",
        treeSha: "another-tree",
      },
    );
    await linkCliReviews("acme/review-agent", 42);
    expect(data.links.map((link) => [link.reviewId, link.exact])).toEqual([
      ["local-1", true],
      ["earlier-snapshot", false],
    ]);
  });
  it("labels an older recorded head accurately in the PR report", async () => {
    await linkCliReviews("acme/review-agent", 42, "local-1");
    const matching = await cliPrReport("acme/review-agent", 42, data.head);
    expect(matching).toContain("matching snapshot and base");
    const newer = await cliPrReport("acme/review-agent", 42, "new-head");
    expect(newer).toContain("does not prove this head");
    expect(newer).toContain("required checks still apply");
  });
  it("refreshes a changed comparison base even when the PR head and tree stay unchanged", async () => {
    await linkCliReviews("acme/review-agent", 42);
    data.base = "new-base";
    const report = await cliPrReport("acme/review-agent", 42, data.head);
    expect(report).toContain("does not prove this head");
    expect(data.links[0]).toMatchObject({ exact: false, headSha: data.head });
    expect(await cliReviewLinks("local-1")).toEqual([
      expect.objectContaining({ exact: false }),
    ]);
  });
  it("never displays cached exact coverage when the current comparison cannot be read", async () => {
    await linkCliReviews("acme/review-agent", 42);
    expect(data.links[0].exact).toBe(true);
    data.unread = true;
    expect(await cliPrReport("acme/review-agent", 42, data.head)).toContain(
      "does not prove this head",
    );
    expect(await cliReviewLinks("local-1")).toEqual([
      expect.objectContaining({ exact: false }),
    ]);
  });
  it("bounds both optional report refreshes even when a dependency ignores cancellation", async () => {
    await linkCliReviews("acme/review-agent", 42);
    vi.useFakeTimers();
    try {
      vi.mocked(githubJson).mockImplementation(() => new Promise(() => {}));
      const publication = cliPrReport("acme/review-agent", 42, data.head);
      const report = cliReviewLinks("local-1");
      const completion = expect(
        linkOpenCliReviews("acme/review-agent", "feature"),
      ).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await publication).toContain("does not prove this head");
      expect(await report).toEqual([expect.objectContaining({ exact: false })]);
      await completion;
      const signals = vi
        .mocked(githubJson)
        .mock.calls.slice(-3)
        .map((call) => call[1]);
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
