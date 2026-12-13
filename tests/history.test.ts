import { describe, expect, it } from "vitest";
import {
  findingRefs,
  fingerprint,
  inHeadOrder,
  neighborhood,
  replayFindings,
  type StoredFinding,
} from "../agent/lib/history";
import type { ReviewResult } from "../agent/lib/review";

describe("fingerprint", () => {
  it("follows the code on the line, not the line number or the claim", () => {
    const first = fingerprint("a.ts", "  if (x) return;", "Returns early.");
    expect(fingerprint("a.ts", "if (x)   return;", "Skips the guard.")).toBe(
      first,
    );
    expect(fingerprint("a.ts", "if (y) return;", "Returns early.")).not.toBe(
      first,
    );
    expect(fingerprint("b.ts", "if (x) return;", "Returns early.")).not.toBe(
      first,
    );
  });

  it("uses the claim when the line has no code", () => {
    expect(fingerprint("a.ts", undefined, "Returns early.")).toBe(
      fingerprint("a.ts", "   ", "Returns  early."),
    );
  });
});

describe("neighborhood", () => {
  it("survives an insertion elsewhere and tells identical lines apart", () => {
    const lines = ["a()", "b()", "return false;", "c()", "d()", "e()"];
    const shifted = ["new()", "new()", ...lines];
    expect(neighborhood(shifted, 5)).toBe(neighborhood(lines, 3));
    const twin = ["x()", "y()", "return false;", "c()", "d()"];
    expect(neighborhood(twin, 3)).not.toBe(neighborhood(lines, 3));
    expect(neighborhood(lines, null)).toBeNull();
  });
});

const finding = (
  id: string,
  fingerprint: string,
  file: string,
  context: string | null = null,
): StoredFinding => ({ id, fingerprint, file, context });

describe("replayFindings", () => {
  // A report that names its repeats states each identity, so a new
  // defect on an earlier finding's line keeps its own reference and thread.
  it("keeps a new defect on an earlier finding's line apart when the report names its repeats", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", startedAt: 1, findings: [finding("a", "x", "a.ts")] },
      {
        headSha: "h2",
        startedAt: 2,
        namesRepeats: true,
        findings: [finding("n", "x", "a.ts")],
        fixedFindings: [{ findingId: "a", evidence: "Verified on h2" }],
      },
    ]);
    expect(outcomes.get("a")).toEqual({
      firstFindingId: "a",
      status: "fixed",
      resolvedSha: "h2",
    });
    expect(outcomes.get("n")).toEqual({
      firstFindingId: "n",
      status: "open",
      resolvedSha: null,
    });
  });

  // After a reset, an older report replays after a newer one, and its finding
  // on the same line stays its own defect.
  it("never joins an older report's finding to one that the ID rule saved", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        startedAt: 2,
        namesRepeats: true,
        findings: [finding("n", "x", "a.ts")],
      },
      { headSha: "h2", startedAt: 1, findings: [finding("o", "x", "a.ts")] },
    ]);
    expect(outcomes.get("n")?.firstFindingId).toBe("n");
    expect(outcomes.get("o")?.firstFindingId).toBe("o");
  });

  it("does not move a descendant regression for an unrelated same-head repeat", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", startedAt: 1, findings: [finding("a", "a", "a.ts")] },
      { headSha: "h2", startedAt: 2, findings: [finding("b", "b", "b.ts")] },
      {
        headSha: "h2",
        startedAt: 4,
        findings: [{ ...finding("b2", "b", "b.ts"), earlierFindingId: "b" }],
        fixedFindings: [{ findingId: "a", evidence: "Verified on h2" }],
      },
      { headSha: "h3", startedAt: 3, findings: [finding("a3", "a", "a.ts")] },
    ]);
    expect(outcomes.get("a3")).toEqual({
      firstFindingId: "a3",
      status: "open",
      resolvedSha: null,
    });
    expect(outcomes.get("a")).toEqual({
      firstFindingId: "a",
      status: "fixed",
      resolvedSha: "h2",
    });
    expect(outcomes.get("b2")?.firstFindingId).toBe("b");
  });
  it("keeps a descendant regression open when a reset also repeats a later head's finding", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", startedAt: 1, findings: [finding("a", "a", "a.ts")] },
      {
        headSha: "h2",
        startedAt: 5,
        findings: [{ ...finding("b2", "b", "b.ts"), earlierFindingId: "b4" }],
        fixedFindings: [{ findingId: "a", evidence: "Verified on h2" }],
      },
      { headSha: "h3", startedAt: 3, findings: [finding("a3", "a", "a.ts")] },
      { headSha: "h4", startedAt: 4, findings: [finding("b4", "b", "b.ts")] },
    ]);
    expect(outcomes.get("a3")).toEqual({
      firstFindingId: "a",
      status: "open",
      resolvedSha: null,
    });
    expect(outcomes.get("b2")).toEqual({
      firstFindingId: "b4",
      status: "open",
      resolvedSha: null,
    });
  });

  it("keeps a later head's regression open after an older head's repeat takes it over", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", startedAt: 1, findings: [finding("a1", "a", "a.ts")] },
      {
        headSha: "h2",
        startedAt: 2,
        findings: [],
        fixedFindings: [{ findingId: "a1", evidence: "Fixed on h2" }],
      },
      {
        headSha: "h2",
        startedAt: 4,
        findings: [{ ...finding("a2", "a", "a.ts"), earlierFindingId: "a3" }],
      },
      {
        headSha: "h2",
        startedAt: 5,
        findings: [],
        fixedFindings: [{ findingId: "a2", evidence: "Fixed on h2" }],
      },
      { headSha: "h3", startedAt: 3, findings: [finding("a3", "a", "a.ts")] },
    ]);
    expect(outcomes.get("a1")?.status).toBe("fixed");
    expect(outcomes.get("a3")?.status).toBe("superseded");
    expect(outcomes.get("a2")).toEqual({
      firstFindingId: "a3",
      status: "open",
      resolvedSha: null,
    });
  });

  it("replays a report in report order, whatever order its findings arrive in", async () => {
    const report = [
      { ...finding("a", "same", "a.ts", "ctx"), position: 1, line: 100 },
      { ...finding("b", "same", "a.ts", "ctx"), position: 2, line: 10 },
    ];
    const replay = (first: StoredFinding[]) =>
      replayFindings([
        { headSha: "h1", startedAt: 1, findings: first },
        {
          headSha: "h2",
          startedAt: 2,
          findings: [finding("c", "same", "a.ts", "ctx")],
        },
        {
          headSha: "h3",
          startedAt: 3,
          findings: [],
          fixedFindings: [{ findingId: "a", evidence: "Verified on h3" }],
        },
      ]);
    const byPosition = await replay(report);
    expect(await replay([...report].reverse())).toEqual(byPosition);
    expect(byPosition.get("c")).toEqual({
      firstFindingId: "a",
      status: "fixed",
      resolvedSha: "h3",
    });
    expect(byPosition.get("b")?.status).toBe("open");
  });

  it("keeps a descendant regression open after an older head verifies the original", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        startedAt: 1,
        findings: [finding("original", "x", "a.ts")],
      },
      {
        headSha: "h2",
        startedAt: 3,
        findings: [],
        fixedFindings: [{ findingId: "original", evidence: "Fixed on h2" }],
      },
      {
        headSha: "h3",
        startedAt: 2,
        findings: [finding("regression", "x", "a.ts")],
      },
    ]);
    expect(outcomes.get("original")).toEqual({
      firstFindingId: "original",
      status: "fixed",
      resolvedSha: "h2",
    });
    expect(outcomes.get("regression")).toEqual({
      firstFindingId: "regression",
      status: "open",
      resolvedSha: null,
    });
  });

  it("honors a later verification after the PR resets to an ancestor", async () => {
    const history = await inHeadOrder(
      [
        {
          headSha: "child",
          startedAt: 1,
          findings: [finding("original", "x", "a.ts")],
        },
        {
          headSha: "parent",
          startedAt: 2,
          findings: [],
          fixedFindings: [
            {
              findingId: "original",
              evidence: "The reset removes the defective change.",
            },
          ],
        },
      ],
      async (older, newer) => older === "parent" && newer === "child",
    );
    expect(history.map((r) => r.headSha)).toEqual(["parent", "child"]);
    const outcomes = await replayFindings(history);
    expect(outcomes.get("original")).toEqual({
      firstFindingId: "original",
      status: "fixed",
      resolvedSha: "parent",
    });
  });

  it("moves legacy copies together before a reset verification", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "parent",
        startedAt: 3,
        findings: [],
        fixedFindings: [
          { findingId: "copy", evidence: "Reset removed defect" },
        ],
      },
      {
        headSha: "child",
        startedAt: 1,
        findings: [finding("original", "x", "a.ts")],
      },
      {
        headSha: "child",
        startedAt: 2,
        findings: [finding("copy", "x", "a.ts")],
      },
    ]);
    expect(outcomes.get("original")).toEqual({
      firstFindingId: "original",
      status: "superseded",
      resolvedSha: null,
    });
    expect(outcomes.get("copy")).toEqual({
      firstFindingId: "original",
      status: "fixed",
      resolvedSha: "parent",
    });
  });

  it.each(["h1", "h2"])(
    "keeps an uncited descendant open after verification on %s",
    async (headSha) => {
      const initial = {
        headSha: "h2",
        startedAt: 2,
        findings: [finding("copy", "x", "a.ts")],
      };
      const verification = {
        headSha,
        startedAt: 3,
        findings: [],
        fixedFindings: [
          { findingId: "copy", evidence: "Reset removed defect" },
        ],
      };
      const outcomes = await replayFindings([
        ...(headSha === "h1"
          ? [verification, initial]
          : [initial, verification]),
        {
          headSha: "h3",
          startedAt: 1,
          findings: [finding("delayed", "x", "a.ts")],
        },
      ]);
      expect(outcomes.get("copy")).toEqual({
        firstFindingId: "copy",
        status: "fixed",
        resolvedSha: headSha,
      });
      expect(outcomes.get("delayed")).toEqual({
        firstFindingId: "delayed",
        status: "open",
        resolvedSha: null,
      });
    },
  );

  it("reserves an earlier finding for its explicit repeat before matching fingerprints", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", findings: [finding("original", "x", "a.ts")] },
      {
        headSha: "h2",
        findings: [
          finding("new-defect", "x", "a.ts"),
          {
            ...finding("repeat", "changed", "a.ts"),
            earlierFindingId: "original",
          },
        ],
      },
    ]);
    expect(outcomes.get("repeat")?.firstFindingId).toBe("original");
    expect(outcomes.get("new-defect")?.firstFindingId).toBe("new-defect");
  });

  it("keeps a changed-line repeat open with the same identity despite a contradictory verification", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding(
            "original",
            fingerprint("a.ts", "if (x === null)", "Missing guard"),
            "a.ts",
          ),
        ],
      },
      {
        headSha: "h2",
        findings: [
          {
            ...finding(
              "repeat",
              fingerprint("a.ts", "if (!x)", "Missing guard"),
              "a.ts",
            ),
            earlierFindingId: "original",
          },
        ],
        fixedFindings: [{ findingId: "original", evidence: "Claimed fixed" }],
      },
    ]);
    expect(outcomes.get("original")?.status).toBe("superseded");
    expect(outcomes.get("repeat")).toEqual({
      firstFindingId: "original",
      status: "open",
      resolvedSha: null,
    });
    expect([
      ...findingRefs(
        [
          {
            findings: [
              {
                id: "original",
                firstFindingId: "original",
                position: 1,
                ref: 4,
              },
              {
                id: "repeat",
                firstFindingId:
                  outcomes.get("repeat")?.firstFindingId ?? "missing",
                position: 1,
                ref: null,
              },
            ],
          },
        ],
        4,
      ),
    ]).toEqual([["repeat", 4]]);
  });

  it("preserves a verified fix through shortened reports and links a recurrence separately", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", findings: [finding("first", "x", "a.ts")] },
      { headSha: "h2", findings: [finding("copy", "x", "a.ts")] },
      {
        headSha: "h3",
        findings: [],
        fixedFindings: [
          {
            findingId: "first",
            evidence: "The guard now rejects the failing input.",
          },
        ],
      },
      { headSha: "h4", findings: [] },
      { headSha: "h5", findings: [finding("recurrence", "x", "a.ts")] },
    ]);
    expect(outcomes.get("first")).toEqual({
      firstFindingId: "first",
      status: "superseded",
      resolvedSha: null,
    });
    expect(outcomes.get("copy")).toEqual({
      firstFindingId: "first",
      status: "fixed",
      resolvedSha: "h3",
    });
    expect(outcomes.get("recurrence")?.firstFindingId).toBe("recurrence");
  });

  it("ignores unknown, future, and contradictory verifications", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", findings: [finding("first", "x", "a.ts")] },
      {
        headSha: "h2",
        findings: [finding("copy", "x", "a.ts")],
        fixedFindings: ["first", "copy", "future", "other-pr"].map(
          (findingId) => ({ findingId, evidence: "Claimed fixed" }),
        ),
      },
      { headSha: "h3", findings: [finding("future", "y", "b.ts")] },
      { headSha: "h4", findings: [] },
    ]);
    expect(outcomes.get("copy")?.status).toBe("open");
    expect(outcomes.get("future")?.status).toBe("open");
  });

  it("records an explicit verification on the same head without inferring one from omission", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding("first", "x", "a.ts"),
          finding("omitted", "y", "a.ts"),
        ],
      },
      {
        headSha: "h1",
        findings: [],
        fixedFindings: [
          {
            findingId: "first",
            evidence:
              "The focused reproduction proves the guard already prevents this failure.",
          },
        ],
      },
    ]);
    expect(outcomes.get("first")?.status).toBe("fixed");
    expect(outcomes.get("omitted")?.status).toBe("open");
  });

  it("links a repeat and keeps every omitted finding open", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding("repeated", "x", "a.ts"),
          finding("gone", "y", "b.ts"),
          finding("missed", "z", "c.ts"),
        ],
      },
      { headSha: "h2", findings: [finding("again", "x", "a.ts")] },
    ]);
    expect(Object.fromEntries(outcomes)).toEqual({
      repeated: {
        firstFindingId: "repeated",
        status: "superseded",
        resolvedSha: null,
      },
      gone: { firstFindingId: "gone", status: "open", resolvedSha: null },
      missed: { firstFindingId: "missed", status: "open", resolvedSha: null },
      again: { firstFindingId: "repeated", status: "open", resolvedSha: null },
    });
  });

  it("matches identical lines one to one by their neighborhood", async () => {
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding("top", "same", "a.ts", "ctx-top"),
          finding("bottom", "same", "a.ts", "ctx-bottom"),
        ],
      },
      {
        headSha: "h2",
        findings: [finding("again", "same", "a.ts", "ctx-bottom")],
      },
    ]);
    expect(outcomes.get("again")?.firstFindingId).toBe("bottom");
    expect(outcomes.get("bottom")?.status).toBe("superseded");
    expect(outcomes.get("top")?.status).toBe("open");
  });

  it("links a repeat to the identical line that keeps the most neighbors", async () => {
    const before = [
      "invoice()",
      "if (!total)",
      "return false;",
      "}",
      "",
      "login()",
      "if (!user)",
      "return false;",
      "}",
      "",
    ];
    const after = ["invoice()", "if (total <= 0)", ...before.slice(2)];
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding("login", "same", "a.ts", neighborhood(before, 8)),
          finding("invoice", "same", "a.ts", neighborhood(before, 3)),
        ],
      },
      {
        headSha: "h2",
        findings: [finding("again", "same", "a.ts", neighborhood(after, 3))],
      },
    ]);
    expect(outcomes.get("again")?.firstFindingId).toBe("invoice");
    expect(outcomes.get("invoice")?.status).toBe("superseded");
    expect(outcomes.get("login")?.status).toBe("open");
  });

  it("prefers an exact neighborhood over the same lines in another order", async () => {
    const file = [
      "a()",
      "",
      "return false;",
      "b()",
      "c()",
      "",
      "a()",
      "return false;",
      "b()",
      "c()",
    ];
    const outcomes = await replayFindings([
      {
        headSha: "h1",
        findings: [
          finding("first", "same", "a.ts", neighborhood(file, 3)),
          finding("second", "same", "a.ts", neighborhood(file, 8)),
        ],
      },
      {
        headSha: "h2",
        findings: [finding("again", "same", "a.ts", neighborhood(file, 8))],
      },
    ]);
    expect(outcomes.get("again")?.firstFindingId).toBe("second");
  });

  it("never fixes a finding when the same head is reviewed again", async () => {
    const outcomes = await replayFindings([
      { headSha: "h1", findings: [finding("first", "x", "a.ts")] },
      { headSha: "h1", findings: [] },
    ]);
    expect(outcomes.get("first")?.status).toBe("open");
  });
});

describe("findingRefs", () => {
  const at = (
    id: string,
    fingerprint: string,
    context: string,
    position: number,
    ref: number | null,
  ) => ({ ...finding(id, fingerprint, "a.ts", context), position, ref });

  // The references after the history rebuild, as saveResult numbers them.
  async function rebuilt(
    reviews: {
      headSha: string;
      findings: ReturnType<typeof at>[];
      fixedFindings?: ReviewResult["fixedFindings"];
    }[],
    lastRef: number,
  ) {
    const outcomes = await replayFindings(reviews);
    const linked = reviews.map((r) => ({
      findings: r.findings.map((f) => ({
        ...f,
        firstFindingId: outcomes.get(f.id)?.firstFindingId ?? f.id,
      })),
    }));
    return Object.fromEntries(findingRefs(linked, lastRef));
  }

  it("keeps each defect's reference when a later report reorders and repeats it", async () => {
    // The second review lists both defects in the other order, and adds one.
    const refs = await rebuilt(
      [
        {
          headSha: "h1",
          findings: [at("a1", "a", "x", 1, 4), at("b1", "b", "y", 2, 5)],
        },
        {
          headSha: "h1",
          findings: [
            at("new", "c", "z", 1, null),
            at("b2", "b", "y", 2, null),
            at("a2", "a", "x", 3, null),
          ],
        },
      ],
      5,
    );
    expect(refs).toEqual({ a2: 4, b2: 5, new: 6 });
  });

  it("numbers new defects after the PR's last reference, in report order", () => {
    const reviews = [
      {
        findings: [3, 1, 2].map((position) => ({
          id: `f${position}`,
          firstFindingId: `f${position}`,
          position,
          ref: null,
        })),
      },
    ];
    expect([...findingRefs(reviews, 7)]).toEqual([
      ["f1", 8],
      ["f2", 9],
      ["f3", 10],
    ]);
  });

  it("keeps the reference that a split defect's reports showed on the new copies of both parts", async () => {
    // A and B were one defect, F1. A late review of a head between theirs
    // finds A2, a repeat of A, and C, whose neighborhood matches B's.
    const refs = await rebuilt(
      [
        { headSha: "h1", findings: [at("a", "same", "ctx-a", 1, 1)] },
        {
          headSha: "h2",
          findings: [
            at("a2", "same", "ctx-a", 1, null),
            at("c", "same", "ctx-b", 2, null),
          ],
        },
        { headSha: "h3", findings: [at("b", "same", "ctx-b", 1, 1)] },
      ],
      1,
    );
    expect(refs).toEqual({ a2: 1, c: 1 });
  });

  it("keeps the shown reference on the next repeat of a defect that a late review split off", async () => {
    // A and B were one defect, F1. A late review of h2 verified A fixed, so B
    // is a new defect. B's report showed F1, so B's next repeat keeps F1.
    const refs = await rebuilt(
      [
        { headSha: "h1", findings: [at("a", "same", "ctx-a", 1, 1)] },
        {
          headSha: "h2",
          findings: [],
          fixedFindings: [{ findingId: "a", evidence: "Verified repair" }],
        },
        { headSha: "h3", findings: [at("b", "same", "ctx-a", 1, 1)] },
        { headSha: "h3", findings: [at("b2", "same", "ctx-a", 1, null)] },
      ],
      1,
    );
    expect(refs).toEqual({ b2: 1 });
  });

  it("keeps both references of a defect that a rebuild joined, and never reuses one", async () => {
    // The file changed from h1 to h3, so A was fixed and B was a new defect:
    // F1 and F2, the PR's last number. A late review of h2 repeats A, and B
    // repeats that copy, so A and B join.
    const refs = await rebuilt(
      [
        { headSha: "h1", findings: [at("a", "same", "ctx-b", 1, 1)] },
        { headSha: "h2", findings: [at("late", "same", "ctx-b", 1, null)] },
        {
          headSha: "h3",
          findings: [
            at("b", "same", "ctx-b", 1, 2),
            at("new", "other", "ctx-n", 2, null),
          ],
        },
      ],
      2,
    );
    expect(refs).toEqual({ late: 1, new: 3 });
  });
});

describe("inHeadOrder", () => {
  // The reviews arrive in commit time order. h1 is the parent of h2, and h3 is
  // unrelated to both.
  const review = (id: string, headSha: string) => ({ id, headSha });
  const isAncestor = async (older: string, newer: string) =>
    older === "h1" && newer === "h2";

  it("moves a parent before a child with the same or an earlier commit time", async () => {
    const ordered = await inHeadOrder(
      [review("newer", "h2"), review("older", "h1"), review("rerun", "h1")],
      isAncestor,
    );
    expect(ordered.map((r) => r.id)).toEqual(["older", "rerun", "newer"]);
  });

  it("moves a parent past an unrelated head to its first child", async () => {
    const ordered = await inHeadOrder(
      [review("child", "h2"), review("other", "h3"), review("parent", "h1")],
      isAncestor,
    );
    expect(ordered.map((r) => r.id)).toEqual(["parent", "child", "other"]);
  });

  it("keeps unrelated heads in commit time order", async () => {
    const ordered = await inHeadOrder(
      [review("first", "h3"), review("second", "h1"), review("third", "h2")],
      isAncestor,
    );
    expect(ordered.map((r) => r.id)).toEqual(["first", "second", "third"]);
  });
});
