import { expect, it, vi } from "vitest";
import { saveResult } from "../agent/lib/db/reviews";
import { findings, reviews } from "../agent/lib/db/schema";
import { reviewResult } from "../agent/lib/review";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  githubRead: vi.fn(),
}));
vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/github", () => ({
  githubRead: mocks.githubRead,
  GitHubReadError: class extends Error {},
}));

it("saves all ten submitted findings with triggers, impacts, evidence, fix directions, locations and references", async () => {
  const headSha = "a".repeat(40);
  const result = reviewResult.parse({
    headSha,
    score: 2,
    scoreReasons: ["Ten confirmed defects."],
    findings: Array.from({ length: 10 }, (_, i) => ({
      severity: i < 8 ? "high" : "medium",
      location: `src/file-${i}.ts:${i + 1}`,
      defect: `Defect ${i}`,
      trigger: `Trigger ${i}`,
      failure: `Impact ${i}`,
      proof: "read",
      evidence: `Evidence ${i}`,
      fix: `Fix ${i}`,
      // A new finding gives closing checks, and a repeat names failing ones.
      ...(i === 1 ? { failingChecks: [2] } : { closingChecks: [`Check ${i}`] }),
      ...(i === 0
        ? {
            proof: "reproduced" as const,
            reproduction: {
              command: "node regression.mjs",
              test: {
                path: "regression.mjs",
                content: "throw new Error('missing age');",
              },
              exitCode: 1,
              output: "Error: missing age\u0000 \n",
            },
          }
        : {}),
    })),
    commands: [],
    doneWhen: [],
    overview: { purpose: "A purpose.", changes: [{ behavior: "A change." }] },
    summary: "Ten confirmed defects.",
    checksNotRun: [],
    unavailableContext: [],
  });
  mocks.githubRead.mockImplementation(
    async () =>
      new Response(
        Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"),
      ),
  );
  const values = vi.fn();
  const set = vi.fn((_: Record<string, unknown>) => ({
    where: () => ({ returning: async () => [{ id: "review" }] }),
  }));
  // The replay reads back the inserted findings of the PR's one review, and
  // the PR already has F1 to F4.
  const stored = () =>
    values.mock.calls[0][0].map((f: object) => ({
      ...f,
      ref: null,
      status: "open",
      resolvedSha: null,
    }));
  const tx = {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    update: () => ({ set }),
    insert: vi.fn(() => ({ values })),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () =>
          fields && "lastRef" in fields
            ? Promise.resolve([{ lastRef: 4 }])
            : {
                orderBy: async () =>
                  !fields
                    ? stored()
                    : "headSha" in fields
                      ? [{ id: "review", headSha }]
                      : [],
              },
      }),
    }),
  };
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        where: async () => [
          { id: "review", repo: "owner/repo", pr: 1, headSha },
        ],
      }),
    }),
    transaction: async (fn: (transaction: typeof tx) => Promise<void>) =>
      fn(tx),
  });

  await saveResult({ sessionId: "session", turnId: "turn" }, result);

  expect(tx.insert).toHaveBeenCalledWith(findings);
  expect(values).toHaveBeenCalledOnce();
  expect(values.mock.calls[0][0]).toEqual(
    result.findings.map((finding, i) =>
      expect.objectContaining({
        reviewId: "review",
        severity: finding.severity,
        position: i + 1,
        file: `src/file-${i}.ts`,
        line: i + 1,
        claim: finding.defect,
        trigger: finding.trigger,
        failure: finding.failure,
        evidence: finding.evidence,
        fix: finding.fix,
        reproduction: finding.reproduction ?? null,
        closingChecks: finding.closingChecks ?? null,
        failingChecks: finding.failingChecks ?? null,
      }),
    ),
  );
  expect(
    set.mock.calls.flatMap(([values]) => ("ref" in values ? [values] : [])),
  ).toEqual(result.findings.map((_, i) => ({ ref: 5 + i })));
});

it("replays stored verifications without overwriting dismissal history", async () => {
  const fixedId = "3a61d93b-55d5-4df8-91a9-65e58ec57ea4";
  const h1 = "a".repeat(40);
  const h2 = "b".repeat(40);
  const h3 = "c".repeat(40);
  const fixedFindings = [
    {
      findingId: fixedId,
      evidence: "Verified the guard against the original failing input.",
    },
  ];
  const stored = [fixedId, "dismissed"].map((id) => ({
    id,
    reviewId: "first",
    firstFindingId: id,
    fingerprint: id,
    file: "a.ts",
    line: 1,
    context: "saved context",
    ref: id === fixedId ? 1 : 2,
    status: "open",
    resolvedSha: null,
    dismissedAt: id === fixedId ? null : new Date("2026-01-01"),
    dismissedBy: id === fixedId ? null : "reviewer",
    dismissedReason: id === fixedId ? null : "Accepted limit",
  }));
  const writes: { table: unknown; values: Record<string, unknown> }[] = [];
  const tx = {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        writes.push({ table, values });
        return {
          where: () => ({ returning: async () => [{ id: "current" }] }),
        };
      },
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () =>
          fields && "lastRef" in fields
            ? Promise.resolve([{ lastRef: 2 }])
            : {
                orderBy: async () =>
                  !fields
                    ? stored
                    : [
                        { id: "first", headSha: h1, fixedFindings: null },
                        { id: "verified", headSha: h2, fixedFindings },
                        { id: "current", headSha: h3, fixedFindings: [] },
                      ],
              },
      }),
    }),
  };
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        where: async () => [
          { id: "current", repo: "owner/repo", pr: 1, headSha: h3 },
        ],
      }),
    }),
    transaction: async (fn: (transaction: typeof tx) => Promise<void>) =>
      fn(tx),
  });
  mocks.githubRead.mockImplementation(
    async (path: string) =>
      new Response(
        JSON.stringify(
          [h1, h2, h3]
            .slice(
              0,
              [h1, h2, h3].indexOf(
                new URL(path, "https://api.github.com").searchParams.get(
                  "sha",
                ) ?? "",
              ) + 1,
            )
            .map((sha) => ({ sha })),
        ),
      ),
  );
  await saveResult(
    { sessionId: "session", turnId: "shortened" },
    reviewResult.parse({
      headSha: h3,
      score: 5,
      scoreReasons: [],
      findings: [],
      fixedFindings: [],
      commands: [],
      doneWhen: [],
      overview: { purpose: "A purpose.", changes: [{ behavior: "A change." }] },
      summary: "Shortened report",
      checksNotRun: [],
      unavailableContext: [],
    }),
  );
  expect(writes.filter((w) => w.table === findings)).toEqual([
    {
      table: findings,
      values: { firstFindingId: fixedId, status: "fixed", resolvedSha: h2 },
    },
  ]);
  expect(writes.find((w) => w.table === reviews)?.values).toMatchObject({
    fixedFindings: [],
    // The history links this result's findings only by their ID.
    namesRepeats: true,
  });
  expect(tx.execute).toHaveBeenCalledTimes(2); // PR lock, then copyDismissals.
});
