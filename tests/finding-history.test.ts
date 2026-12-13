import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { expect, it, vi } from "vitest";
import {
  checkReports,
  closingChecksOf,
  earlierFindings,
  fixedThreads,
  fixReview,
  requestedHeads,
  reviewedHeads,
  reviewRunning,
  sinceLastReview,
} from "../agent/lib/db/reviews";
import { formatEarlierReviews } from "../agent/lib/report";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), githubRead: vi.fn() }));
vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/github", () => ({
  githubRead: mocks.githubRead,
  GitHubReadError: class extends Error {},
}));

function history(unavailable = false) {
  const heads = [1, 2, 3].map((n) => ({
    id: `r${n}`,
    headSha: `h${n}`,
    startedAt: new Date(n * 1000),
    fixedFindings: n === 2 ? [{ findingId: "a", evidence: "Verified" }] : [],
  }));
  const rows = ["a", "b", "c"].map((id, i) => ({
    finding: {
      id,
      reviewId: heads[i].id,
      firstFindingId: id,
      earlierFindingId: i ? ["a", "b"][i - 1] : null,
      fingerprint: id,
      context: null,
      file: "a.ts",
      line: 1,
      ref: i + 1,
      position: 1,
      severity: "high",
      claim: "Defect",
      fix: `Repair from ${heads[i].headSha}`,
      failure: "Impact",
      status: i === 2 ? "open" : "fixed",
      resolvedSha: i === 2 ? null : "h3",
      githubCommentId: i + 100,
    },
    review: heads[i],
  }));
  mocks.getDb.mockReturnValue({
    select: (fields?: unknown) => ({
      from: () => {
        const query = {
          where: () => ({ orderBy: async () => (fields ? rows : heads) }),
        };
        return { ...query, innerJoin: () => query };
      },
    }),
  });
  mocks.githubRead.mockImplementation(async (path: string) => {
    if (unavailable) throw new Error("GitHub unavailable");
    const head = new URL(path, "https://api.github.com").searchParams.get(
      "sha",
    );
    return new Response(
      JSON.stringify(
        heads
          .slice(0, heads.findIndex((r) => r.headSha === head) + 1)
          .map((r) => ({ sha: r.headSha })),
      ),
    );
  });
  return { heads, rows };
}

it.each([false, true])(
  "joins split explicit copies and keeps their threads open (GitHub unavailable: %s)",
  async (unavailable) => {
    history(unavailable);
    const earlier = await earlierFindings("owner/repo", 1);
    expect(earlier).toHaveLength(1);
    expect(earlier[0]).toMatchObject({
      findingId: "c",
      fix: "Repair from h3",
      sourceHead: "h3",
      refs: [1, 2, 3],
      status: "open",
      fixedAt: null,
      commentIds: [100, 101, 102],
    });
    expect(earlier[0].reports).toHaveLength(3);
    expect(await fixedThreads("owner/repo", 1)).toEqual([]);
  },
);

it("keeps advice and its head from the ancestry-selected copy, not a late older report", async () => {
  const { heads, rows } = history();
  const last = rows[2];
  heads.push({
    ...heads[0],
    id: "late",
    startedAt: new Date(4000),
    fixedFindings: [],
  });
  rows.push({
    finding: {
      ...last.finding,
      id: "late-copy",
      reviewId: "late",
      earlierFindingId: "a",
      fix: "Stale advice",
    },
    review: heads[3],
  });
  const found = await earlierFindings("owner/repo", 1);
  expect(found[0]).toMatchObject({
    findingId: "c",
    fix: "Repair from h3",
    sourceHead: "h3",
  });
  expect(formatEarlierReviews(found, [])).toContain("source head h3");
  expect(formatEarlierReviews(found, [])).not.toContain("Stale advice");
});

// Each trigger that a linked report gave is an example to check. An
// exact repeat appears once, and a shorter trigger inside an earlier one stays.
it("gives each distinct trigger of a finding's reports, oldest first", async () => {
  const { rows } = history();
  const triggers = ["`git fetch --all`", "`git fetch --all`", "`git fetch`"];
  for (const [i, r] of rows.entries()) {
    Object.assign(r.finding, { trigger: triggers[i] });
  }
  expect(await earlierFindings("owner/repo", 1)).toEqual([
    expect.objectContaining({
      trigger: "`git fetch --all` Another report's trigger: `git fetch`",
    }),
  ]);
});

it("keeps historical examples open while a lower-severity remainder is reported", async () => {
  const { heads, rows } = history();
  for (const head of heads) head.fixedFindings = [];
  Object.assign(rows[0].finding, { trigger: "Deleted or renamed repository" });
  Object.assign(rows[1].finding, { trigger: "Deleted or renamed repository" });
  Object.assign(rows[2].finding, {
    severity: "medium",
    trigger: "Renamed repository",
    fix: "Correct the saved old enrollment without exposing private names.",
  });
  const [finding] = await earlierFindings("owner/repo", 1);
  expect(finding).toMatchObject({
    findingId: "c",
    severity: "medium",
    status: "open",
    fixedAt: null,
    refs: [1, 2, 3],
  });
  expect(finding.trigger).toContain("Deleted or renamed repository");
  expect(finding.trigger).toContain("Renamed repository");
  expect(rows[0].finding.severity).toBe("high");
  expect(await fixedThreads("owner/repo", 1)).toEqual([]);
});

// A thread that also shows an open defect, such as one that a history
// split took apart, stays unresolved.
it("keeps a thread open while another defect that it shows is open", async () => {
  const { heads, rows } = history();
  rows.splice(1);
  rows.push({
    finding: {
      ...rows[0].finding,
      id: "n",
      reviewId: heads[2].id,
      firstFindingId: "n",
      earlierFindingId: null,
      ref: 2,
      status: "open",
      resolvedSha: null,
    },
    review: heads[2],
  });
  expect(await earlierFindings("owner/repo", 1)).toEqual([
    expect.objectContaining({ findingId: "a", status: "fixed" }),
    expect.objectContaining({ findingId: "n", status: "open" }),
  ]);
  expect(await fixedThreads("owner/repo", 1)).toEqual([]);
});

it("preserves the verifying head when a legacy writer overwrites the resolution head", async () => {
  const { rows } = history();
  rows.splice(1);
  expect(await earlierFindings("owner/repo", 1)).toEqual([
    expect.objectContaining({ findingId: "a", status: "fixed", fixedAt: "h2" }),
  ]);
  expect(await fixedThreads("owner/repo", 1)).toEqual([100]);
});

// An older version saved these reviews without fix verifications, and
// one summary claims the fix in prose.
it("reads no fix from an older review's summary or stored status", async () => {
  const { heads, rows } = history();
  rows.splice(1);
  for (const h of heads) {
    Object.assign(h, { fixedFindings: null, summary: "F1 is fixed." });
  }
  expect(await earlierFindings("owner/repo", 1)).toEqual([
    expect.objectContaining({ findingId: "a", status: "open", fixedAt: null }),
  ]);
  expect(await fixedThreads("owner/repo", 1)).toEqual([]);
});

it("names the finding history that each reviewed head's record lacks", async () => {
  const row = (head: string, fixedFindings: unknown, untriggered: boolean) => ({
    head,
    startedAt: new Date(0),
    summary: "F1 is fixed.",
    overview: null,
    fixedFindings,
    untriggered,
  });
  const found = [
    row("h1", null, true),
    row("h2", null, false),
    row("h3", [], false),
  ];
  let fields: { untriggered?: SQL } = {};
  mocks.getDb.mockReturnValue({
    select: (selected: typeof fields) => {
      fields = selected;
      return {
        from: () => ({ where: () => ({ orderBy: async () => found }) }),
      };
    },
  });
  expect(
    (await reviewedHeads("owner/repo", 1)).map((r) => [r.head, r.missing]),
  ).toEqual([
    ["h1", ["findings", "fixes"]],
    ["h2", ["fixes"]],
    ["h3", []],
  ]);
  // The subquery must name the outer review: an unqualified "id" is the
  // finding's own, so the check would never match.
  expect(new PgDialect().sqlToQuery(fields.untriggered as SQL).sql).toContain(
    'f.review_id = "reviews".id',
  );
});

// The last review's finding count decides the next review's kind.
const reviewRows = (current: unknown, reviewed: unknown[]) => {
  let fields: { findings?: SQL } = {};
  mocks.getDb.mockReturnValue({
    select: (selected: typeof fields) => {
      fields = selected;
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(current ? [current] : []), {
              orderBy: async () => reviewed,
            }),
        }),
      };
    },
  });
  return () => fields;
};
const reviewed = (head: string, findings: number) => ({
  head,
  startedAt: new Date(0),
  summary: "",
  overview: null,
  fixedFindings: [],
  untriggered: false,
  findings,
});
const key = { sessionId: "s", turnId: "t" };

it("names a fix review from the last review's findings", async () => {
  const running = { repo: "owner/repo", pr: 1 };
  const fields = reviewRows(running, [reviewed("h1", 0), reviewed("h2", 2)]);
  expect(await fixReview(key)).toBe("h2");
  expect(new PgDialect().sqlToQuery(fields().findings as SQL).sql).toContain(
    'f.review_id = "reviews".id',
  );
  expect((await reviewedHeads("owner/repo", 1)).map((r) => r.findings)).toEqual(
    [0, 2],
  );

  // After a clean review, the changes are new work.
  reviewRows(running, [reviewed("h1", 2), reviewed("h2", 0)]);
  expect(await fixReview(key)).toBeNull();
  // A first review, and a review whose result is already saved.
  reviewRows(running, []);
  expect(await fixReview(key)).toBeNull();
  reviewRows(null, [reviewed("h1", 2)]);
  expect(await fixReview(key)).toBeNull();
});

it("gives a repeat the closing checks of the first report", async () => {
  const stored: Record<
    string,
    { checks: string[] | null; earlier: string | null }
  > = {
    first: { checks: ["One.", "Two."], earlier: null },
    second: { checks: null, earlier: "first" },
    third: { checks: null, earlier: "second" },
    legacy: { checks: null, earlier: null },
  };
  const asked: string[] = [];
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        where: async (condition: SQL) => {
          const { params } = new PgDialect().sqlToQuery(condition);
          asked.push(params[0] as string);
          const row = stored[params[0] as string];
          return row ? [row] : [];
        },
      }),
    }),
  });
  expect(await closingChecksOf("third")).toEqual(["One.", "Two."]);
  expect(asked).toEqual(["third", "second", "first"]);
  expect(await closingChecksOf("legacy")).toBeNull();
  expect(await closingChecksOf("unknown")).toBeNull();
});

it("keeps the first report's closing checks on a repeated finding", async () => {
  const { rows } = history();
  Object.assign(rows[0].finding, { closingChecks: ["First report's check."] });
  Object.assign(rows[2].finding, { closingChecks: ["A repeat's own check."] });
  const [found] = await earlierFindings("owner/repo", 1);
  expect(found).toMatchObject({
    findingId: "c",
    closingChecks: ["First report's check."],
  });
  const text = formatEarlierReviews([found], []);
  expect(text).toContain("Run exactly these, and do not add a check:");
  expect(text).toContain("  1. First report's check.");
  expect(text).not.toContain("A repeat's own check.");
});

// A CLI review does not conclude a head while a review of another head of the
// PR can still run. A turn takes its request at its first model call, before
// its checkout gives it a record, so a taken request counts.
it("reads the heads of the PR's requests of the last hour, taken or not", async () => {
  let where: SQL | undefined;
  const db = {
    selectDistinct: () => ({
      from: () => ({
        where: async (condition: SQL) => {
          where = condition;
          return [{ headSha: "h1" }, { headSha: "h2" }];
        },
      }),
    }),
  };
  expect(await requestedHeads(db as never, "owner/repo", 1)).toEqual([
    "h1",
    "h2",
  ]);
  const { sql, params } = new PgDialect().sqlToQuery(where as SQL);
  expect(sql).toBe(
    `("review_requests"."repo" = $1 and "review_requests"."pr" = $2 and "review_requests"."sent_at" > now() - interval '1 hour')`,
  );
  expect(params).toEqual(["owner/repo", 1]);
});

// A review whose check write failed still runs and can report findings, so the
// read does not ask for a check run. An eval's review has another trigger.
it("reads a running review of the PR from the GitHub channel, with or without a check run", async () => {
  let where: SQL | undefined;
  let rows: { id: string }[] = [{ id: "r1" }];
  const db = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          where = condition;
          return { limit: async () => rows };
        },
      }),
    }),
  };
  expect(await reviewRunning("owner/repo", 1, db as never)).toBe(true);
  const { sql, params } = new PgDialect().sqlToQuery(where as SQL);
  expect(sql).toBe(
    `("reviews"."repo" = $1 and "reviews"."pr" = $2 and "reviews"."status" = $3 and "reviews"."trigger" = $4)`,
  );
  expect(params).toEqual(["owner/repo", 1, "running", "channel:github"]);

  rows = [];
  expect(await reviewRunning("owner/repo", 1, db as never)).toBe(false);
});

// The records decide each row of "Since the last review".
it("reads what a review changed against the reviews before it", async () => {
  const at = (n: number) => new Date(n * 1000);
  const review = (n: number, fixedFindings: unknown[]) => ({
    id: `r${n}`,
    repo: "owner/repo",
    pr: 1,
    headSha: `h${n}`,
    startedAt: at(n),
    commands: [],
    fixedFindings,
  });
  const heads = [
    review(1, []),
    review(2, [
      { findingId: "f2", evidence: "Guarded." },
      { findingId: "f3", evidence: "Removed." },
    ]),
  ];
  const finding = (id: string, ref: number, head: number, more = {}) => ({
    finding: {
      id,
      reviewId: `r${head}`,
      firstFindingId: id,
      earlierFindingId: null,
      fingerprint: id,
      context: null,
      file: `${id}.ts`,
      line: ref,
      ref,
      position: ref,
      severity: "high",
      claim: `Claim ${ref}`,
      status: "open",
      resolvedSha: null,
      dismissedAt: null,
      ...more,
    },
    review: heads[head - 1],
  });
  const rows = [
    finding("f1", 1, 1, { dismissedAt: at(1) }),
    finding("f2", 2, 1),
    finding("f3", 3, 1),
    finding("f4", 4, 1),
    finding("f5", 5, 2),
    finding("f4-again", 4, 2, { earlierFindingId: "f4" }),
  ];
  // The reads of one call, in order: the review, the head before it, then the
  // PR's saved reviews and findings.
  const reads = (current?: (typeof heads)[number]) => {
    const queue: unknown[] = [
      current ? [current] : [],
      current === heads[0] ? [] : [{ head: "h1" }],
      heads,
      rows,
    ];
    mocks.getDb.mockReturnValue({
      select: () => {
        const result = queue.shift();
        const query = Object.assign(Promise.resolve(result), {
          from: () => query,
          innerJoin: () => query,
          where: () => query,
          orderBy: () => query,
          limit: () => query,
        });
        return query;
      },
    });
  };
  mocks.githubRead.mockImplementation(async (path: string) => {
    const head = new URL(path, "https://api.github.com").searchParams.get(
      "sha",
    );
    const commits = head === "h1" ? ["h1"] : ["h2", "h1"];
    return new Response(JSON.stringify(commits.map((sha) => ({ sha }))));
  });
  const key = { sessionId: "s", turnId: "t" };

  reads(heads[1]);
  expect(await sinceLastReview(key)).toEqual({
    head: "h1",
    fixed: [2, 3].map((ref) => ({
      refs: [ref],
      location: `f${ref}.ts:${ref}`,
      severity: "high",
      claim: `Claim ${ref}`,
      evidence: ref === 2 ? "Guarded." : "Removed.",
    })),
    repeated: [{ refs: [4], location: "f4-again.ts:4" }],
    fresh: [{ refs: [5], location: "f5.ts:5" }],
    unreported: [{ refs: [1], location: "f1.ts:1", dismissed: true }],
  });
  // A first review, and a review without a saved record.
  reads(heads[0]);
  expect(await sinceLastReview(key)).toBeNull();
  reads(undefined);
  expect(await sinceLastReview(key)).toBeNull();
});

// A failed head order replays without fix verifications, so the PR
// review posts no section instead of listing verified fixes as open.
it("says nothing about the last review when GitHub cannot order the heads", async () => {
  const { heads, rows } = history(true);
  Object.assign(heads[2], { repo: "owner/repo", pr: 1, commands: [] });
  mocks.getDb.mockReturnValue({
    select: (fields?: Record<string, unknown>) => ({
      from: () => {
        const found = fields && "finding" in fields ? rows : heads;
        const orderBy = () =>
          Object.assign(Promise.resolve(found), {
            limit: async () => [{ head: "h2" }],
          });
        const query = {
          where: () => Object.assign(Promise.resolve([heads[2]]), { orderBy }),
        };
        return { ...query, innerJoin: () => query };
      },
    }),
  });
  expect(await sinceLastReview({ sessionId: "s", turnId: "t" })).toBeNull();
  expect(mocks.githubRead).toHaveBeenCalled();
});

// The repair block publishes these texts, so a repeat that names a finding of
// another PR gets none.
it("reads closing checks only from the review's own PR", async () => {
  const conditions: unknown[][] = [];
  mocks.getDb.mockReturnValue({
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: async (condition: SQL) => {
          if ("repo" in fields) return [{ repo: "owner/repo", pr: 1 }];
          conditions.push(new PgDialect().sqlToQuery(condition).params);
          return [];
        },
      }),
    }),
  });
  expect(
    await closingChecksOf("foreign", { sessionId: "s", turnId: "t" }),
  ).toBeNull();
  expect(conditions).toEqual([["foreign", "owner/repo", 1]]);
});

// The full check renders the saved record, so the record's values must reach
// it.
it("reads the checks that could not run into the check's report", async () => {
  const checksNotRun = [{ check: "A live charge", reason: "No credential." }];
  const saved = { id: "r1", checkRunId: 1, score: 5, checksNotRun };
  const answers = [[saved], []];
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        where: () => {
          const rows = answers.shift() ?? [];
          return Object.assign(Promise.resolve(rows), {
            orderBy: async () => rows,
          });
        },
      }),
    }),
  });
  const [found] = await checkReports(["r1"]);
  expect(found.report.checksNotRun).toEqual(checksNotRun);
});
