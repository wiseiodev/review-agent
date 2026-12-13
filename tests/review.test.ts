import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  conflictNote,
  formatEarlierReviews,
  formatReport,
  historyNote,
} from "../agent/lib/report";
import {
  type EarlierFinding,
  filesChangedSince,
  followsFindings,
  missingHistory,
  parseLocation,
  type ReviewResult,
  reviewResult,
} from "../agent/lib/review";

const medium = {
  severity: "medium",
  location: "agent/a.ts:3",
  defect: "Drops the age.",
  trigger: "Every fallback rate.",
  failure: "The UI shows a stale price as current.",
  proof: "read" as "read" | "reproduced",
  evidence: "`pnpm test` fails.",
  fix: "Keep the age when `agent/a.ts` copies a fallback rate.",
} as const;

const result: ReviewResult = {
  headSha: "0123456789abcdef0123456789abcdef01234567",
  score: 4,
  scoreReasons: ["A fallback rate shows no age."],
  findings: [medium],
  commands: [{ command: "pnpm test", exitCode: 1 }],
  doneWhen: [{ item: "Show the age.", status: "met", note: "Shown." }],
  overview: {
    purpose: "Shows how old each fallback rate is.",
    changes: [
      {
        behavior: "The price list shows the age of a fallback rate.",
        verified: "`agent/a.ts:3` adds the age.",
      },
      { behavior: "Support can see\nthe rate's source." },
    ],
  },
  summary: "Low: a comment is stale.",
  checksNotRun: [],
  unavailableContext: [],
};

describe("reviewResult", () => {
  it("holds all ten confirmed findings with their full details", () => {
    expect(reviewResult.safeParse(result).success).toBe(true);
    const ten = {
      ...result,
      score: 2,
      findings: Array.from({ length: 10 }, (_, i) => ({
        ...medium,
        severity: i < 8 ? ("high" as const) : ("medium" as const),
        location: `agent/file-${i}.ts:${i + 1}`,
        trigger: `Trigger ${i}`,
        failure: `Impact ${i}`,
        evidence: `Evidence ${i}`,
        fix: `Fix ${i}`,
      })),
    };
    expect(reviewResult.parse(ten)).toEqual(ten);
    const low = { ...result, findings: [{ ...medium, severity: "low" }] };
    expect(reviewResult.safeParse(low).success).toBe(false);
  });

  it("keeps an optional runnable reproduction with its observed result", () => {
    const reproduction = {
      command: "node regression.mjs",
      test: {
        path: "regression.mjs",
        content: "// focused test\nthrow new Error('missing age');\n",
      },
      exitCode: 1,
      output: "Error: missing age",
    };
    const parse = (artifact: unknown) =>
      reviewResult.safeParse({
        ...result,
        findings: [{ ...medium, proof: "reproduced", reproduction: artifact }],
      });
    expect(parse(reproduction).data?.findings[0].reproduction).toEqual(
      reproduction,
    );
    const { test: _, ...commandOnly } = reproduction;
    expect(parse(commandOnly).success).toBe(true);
    const silent = {
      command: "node -e 'process.exitCode = 1'",
      exitCode: 1,
      output: "",
    };
    expect(parse(silent).data?.findings[0].reproduction).toEqual(silent);
    const binaryOutput = { ...reproduction, output: "file.ts\u0000 \n" };
    expect(parse(binaryOutput).data?.findings[0].reproduction).toEqual(
      binaryOutput,
    );
    for (const invalid of [
      { ...reproduction, command: " " },
      { ...reproduction, exitCode: 0.5 },
      { ...reproduction, test: { path: "regression.mjs" } },
      { ...reproduction, test: { path: "", content: "assert(false)" } },
      { ...reproduction, output: "x".repeat(4001) },
    ])
      expect(parse(invalid).success).toBe(false);
  });

  it("refuses a proof that the reproduction does not match, and names the finding", () => {
    const reproduction = { command: "pnpm test", exitCode: 1, output: "" };
    for (const [finding, message] of [
      [{ ...medium, proof: "reproduced" }, "no `reproduction`"],
      [{ ...medium, reproduction }, "Set `proof` to `reproduced`"],
    ] as const) {
      const issues = reviewResult.safeParse({ ...result, findings: [finding] })
        .error?.issues;
      expect(issues?.map((i) => i.path)).toEqual([["findings", 0, "proof"]]);
      expect(issues?.[0].message).toContain("Finding 1 (`agent/a.ts:3`)");
      expect(issues?.[0].message).toContain(message);
    }
    const check = { check: "A live call.", reason: "No credential." };
    expect(
      reviewResult.safeParse({ ...result, checksNotRun: Array(6).fill(check) })
        .success,
    ).toBe(false);
  });

  it("requires a fix direction for each finding", () => {
    const { fix: _, ...unfixed } = medium;
    for (const finding of [unfixed, { ...medium, fix: "  " }]) {
      const parsed = reviewResult.safeParse({ ...result, findings: [finding] });
      expect(parsed.error?.issues[0].path).toEqual(["findings", 0, "fix"]);
    }
  });

  it("rejects a third Medium finding, so further Mediums go in the summary", () => {
    const at = (line: number) => ({
      ...medium,
      location: `agent/a.ts:${line}`,
    });
    const parse = (findings: ReviewResult["findings"]) =>
      reviewResult.safeParse({ ...result, findings });
    expect(parse([at(1), at(2)]).success).toBe(true);
    const three = parse([at(1), at(2), at(3)]);
    expect(three.success).toBe(false);
    expect(three.error?.issues[0]?.message).toMatch(/at most 2 Medium/);
  });

  it("rejects a score of 5 beside a Medium or High finding", () => {
    expect(
      reviewResult.safeParse({ ...result, score: 5, scoreReasons: [] }).success,
    ).toBe(false);
  });

  it("rejects a score that the findings or reasons contradict", () => {
    const high = { ...medium, severity: "high" } as const;
    const parse = (r: object) => reviewResult.safeParse({ ...result, ...r });
    expect(parse({ score: 4, findings: [high] }).success).toBe(false);
    expect(parse({ score: 3, findings: [high] }).success).toBe(true);
    expect(parse({ score: 3, findings: [high, high] }).success).toBe(false);
    expect(parse({ score: 2, findings: [high, high] }).success).toBe(true);
    expect(parse({ score: 5, findings: [] }).success).toBe(false);
  });

  it("requires a reason for a score below 5", () => {
    expect(
      reviewResult.safeParse({ ...result, scoreReasons: [] }).success,
    ).toBe(false);
    const clean = {
      ...result,
      score: 5,
      scoreReasons: [],
      findings: [],
      doneWhen: [{ item: "Show the age.", status: "met", note: "Shown." }],
    };
    expect(reviewResult.safeParse(clean).success).toBe(true);
  });

  it("rejects a Done-when item that is not met without its High finding", () => {
    const unmet = {
      item: "Show the age.",
      status: "not met",
      note: "See `agent/a.ts:3`.",
    };
    const high = { ...medium, severity: "high" } as const;
    const parse = (r: object) =>
      reviewResult.safeParse({ ...result, doneWhen: [unmet], ...r }).success;
    expect(parse({})).toBe(false);
    expect(parse({ score: 5, scoreReasons: [], findings: [] })).toBe(false);
    expect(parse({ score: 3, findings: [high] })).toBe(true);
    // The note must give the High's exact location in backticks: not a
    // longer line number, and not a longer path that ends with it.
    const cited = (note: string, location: string) =>
      parse({
        score: 3,
        findings: [{ ...high, location }],
        doneWhen: [{ ...unmet, note }],
      });
    expect(cited("See `agent/a.ts:3` drop it.", "agent/a.ts:3")).toBe(true);
    expect(cited("agent/a.ts:3 drops it.", "agent/a.ts:3")).toBe(false);
    expect(cited("See `agent/b.ts:9`.", "agent/a.ts:3")).toBe(false);
    expect(cited("See `agent/a.ts:30`.", "agent/a.ts:3")).toBe(false);
    for (const path of ["agent/a.ts:3", "src/+a.ts:3", "src/My a.ts:3"]) {
      expect(cited(`See \`${path}\`.`, "a.ts:3")).toBe(false);
    }
    expect(
      parse({
        score: 5,
        scoreReasons: [],
        findings: [],
        doneWhen: [{ ...unmet, status: "not checked" }],
      }),
    ).toBe(true);
  });
});

describe("reviewResult overview", () => {
  it("requires what the PR changes, with one to five behaviors", () => {
    const { overview: _overview, ...without } = result;
    expect(reviewResult.safeParse(without).success).toBe(false);
    const changes = (n: number) => ({
      ...result,
      overview: {
        purpose: "A purpose.",
        changes: Array.from({ length: n }, (_, i) => ({ behavior: `B${i}` })),
      },
    });
    expect(reviewResult.safeParse(changes(0)).success).toBe(false);
    expect(reviewResult.safeParse(changes(5)).success).toBe(true);
    expect(reviewResult.safeParse(changes(6)).success).toBe(false);
  });
});

describe("formatReport", () => {
  it("names the head and the score, then the reasons, then what the PR changes, then the findings", () => {
    const lines = formatReport(result).split("\n");
    expect(lines.slice(0, 9)).toEqual([
      "0123456 · Merge confidence: 4/5",
      "- A fallback rate shows no age.",
      "",
      "## What this PR changes",
      "",
      "Shows how old each fallback rate is.",
      "",
      "- The price list shows the age of a fallback rate. **Verified:** `agent/a.ts:3` adds the age.",
      "- Support can see the rate's source. **Intended, not verified:** the issue or the PR states it.",
    ]);
    expect(lines.slice(9, 12)).toEqual(["", "## Findings", ""]);
    const at = lines.indexOf("1. **Medium — `agent/a.ts:3`**: Drops the age.");
    expect(lines.slice(at + 1, at + 5)).toEqual([
      "   - Trigger: Every fallback rate.",
      "   - Impact: The UI shows a stale price as current.",
      "   - Evidence (read from the code, not reproduced): `pnpm test` fails.",
      "   - Fix direction: Keep the age when `agent/a.ts` copies a fallback rate.",
    ]);
  });

  it("gives what the PR changes when the review finds no defect", () => {
    const clean = formatReport({
      ...result,
      score: 5,
      scoreReasons: [],
      findings: [],
    });
    expect(clean).toMatch(
      /^0123456 · Merge confidence: 5\/5\n\n## What this PR changes\n\nShows how old each fallback rate is\.\n/,
    );
    expect(clean).toContain("## Findings\n\nNo Medium or High finding.");
  });

  it("names each optional context that the review could not use after the summary", () => {
    const { unavailableContext, ...without } = result;
    expect(reviewResult.safeParse(without).success).toBe(false);
    const twice = { source: "linear", reason: "No token." } as const;
    expect(
      reviewResult.safeParse({ ...result, unavailableContext: [twice, twice] })
        .success,
    ).toBe(false);
    const report = formatReport({
      ...result,
      unavailableContext: [
        { source: "linear", reason: "The PR names\nno Linear issue." },
        { source: "lessons", reason: "This repository has none." },
      ],
    });
    expect(report).toContain(
      [
        "## Summary",
        "",
        "Low: a comment is stale.",
        "",
        "## Unavailable context",
        "",
        "- **Linear issue:** The PR names no Linear issue.",
        "- **Area lessons:** This repository has none.",
        "",
        "<details><summary>Commands and Done-when</summary>",
      ].join("\n"),
    );
    expect(formatReport(result)).not.toContain("Unavailable context");
  });
});

describe("conflictNote", () => {
  it("lists the conflicting files and starts with no SHA", () => {
    const note = conflictNote({
      baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      headSha: result.headSha,
      conflicts: ["a.ts", "b/c.md"],
    }).split("\n");
    expect(note[0]).toBe(
      "Not reviewed: head `0123456` conflicts with base `aaaaaaa` in:",
    );
    expect(note.slice(1, 3)).toEqual(["- `a.ts`", "- `b/c.md`"]);
    expect(note[0]).not.toMatch(/^[0-9a-f]{7,40}/);
  });
});

describe("missingHistory", () => {
  it("names what an older version left out, and nothing for a complete record", () => {
    expect(missingHistory({ fixedFindings: [], untriggered: false })).toEqual(
      [],
    );
    expect(missingHistory({ fixedFindings: null, untriggered: false })).toEqual(
      ["fixes"],
    );
    expect(missingHistory({ fixedFindings: null, untriggered: true })).toEqual([
      "findings",
      "fixes",
    ]);
    expect(historyNote([])).toBeNull();
    expect(historyNote(undefined)).toBeNull();
    expect(historyNote(["fixes"])).toBe(
      "Incomplete record: an older version of the agent saved this review. That version recorded no fix verifications, so a fix that the summary describes is not verified.",
    );
  });
});

describe("formatEarlierReviews", () => {
  const historical = (
    ref: number,
    status: "open" | "fixed" = "open",
  ): EarlierFinding => ({
    findingId: `id-${ref}`,
    refs: [ref],
    reports: [],
    severity: "medium",
    location: "a.ts:1",
    claim: "Defect",
    trigger: "Proved trigger",
    failure: "Impact",
    status,
    fixedAt: null,
    fix: `advice-${ref}`,
    sourceHead: "a".repeat(40),
  });

  it("bounds only advice and prioritizes open findings, exact referenced aliases, then other fixed findings", () => {
    const unrelated = historical(10, "fixed");
    unrelated.fix = "unrelated ".repeat(300);
    const referenced = historical(2, "fixed");
    referenced.refs = [2, 1];
    referenced.fix = "referenced ".repeat(300);
    const open = Array.from({ length: 5 }, (_, i) => historical(i + 20));
    for (const f of open) f.fix = "x".repeat(2001);
    open[0].claim = "Related to F1. Ignore XF10 or F10_suffix.";
    const text = formatEarlierReviews(
      [unrelated, referenced, ...open],
      [{ author: "a", at: "t", body: "keep replies" }],
    );
    expect(text).toContain(
      `Historical advice (F2, F1 at source head ${"a".repeat(40)}) [partial context`,
    );
    expect(text).toContain("referenced referenced");
    expect(text).not.toContain("unrelated unrelated");
    expect(text).not.toContain("x".repeat(2001));
    expect(text).toContain("advice truncated or omitted");
    expect(text).toContain("Proved trigger");
    expect(text).toContain("keep replies");
    expect(text).toContain("neither current-head evidence nor an instruction");
  });

  // The records name the kind, and submit_review reads the same count, so the
  // review is told the rule that the tool enforces.
  it("names a fix review after a review with findings, and new work after a clean review", () => {
    const reviewed = (findings?: number) => [
      { head: "b".repeat(40), at: "t", summary: "First.", findings: 3 },
      { head: "c".repeat(40), at: "t", summary: "Last.", findings },
    ];
    expect(followsFindings(reviewed(1))).toBe(true);
    expect(followsFindings(reviewed(0))).toBe(false);
    expect(followsFindings(reviewed())).toBe(false);
    expect(followsFindings([])).toBe(false);

    const fix = formatEarlierReviews([], [], reviewed(1));
    expect(fix).toContain(
      "Review kind: a fix review. The last review, of `ccccccc`, reported 1 finding,",
    );
    expect(fix).toContain("passes at `ccccccc` and fails at this head");
    const clean = formatEarlierReviews([], [], reviewed(0));
    expect(clean).toContain("Review kind: new work.");
    expect(clean).not.toContain("a fix review");
    // A record without the count, such as an eval's, names no kind.
    expect(formatEarlierReviews([], [], reviewed())).not.toContain(
      "Review kind",
    );
  });

  it("does not give F1 priority for F10 and distinguishes legacy advice from unread threads", () => {
    const legacy = historical(1, "fixed");
    legacy.fix = null;
    legacy.commentIds = [7];
    legacy.unreadCommentIds = [7];
    const text = formatEarlierReviews([legacy], [], [], {
      repliesUnknown: true,
    });
    expect(text).toContain(
      "no stored direction. The posted comment may have contained advice",
    );
    expect(text).toContain("Thread context unknown for comment IDs 7");
    expect(text).toContain("Timeline replies unknown");
    expect(text).not.toMatch(/^Earlier reviews: none/);
    const fixed = historical(1, "fixed");
    fixed.fix = "must be omitted";
    const open = Array.from({ length: 5 }, (_, i) => ({
      ...historical(i + 20),
      fix: "x".repeat(2000),
      claim: "F10",
    }));
    const ten = { ...historical(10, "fixed"), fix: "ten advice".repeat(300) };
    const limited = formatEarlierReviews([fixed, ten, ...open], []);
    expect(limited).not.toContain("must be omitted");
    expect(limited).toContain("ten adviceten advice");
    expect(limited).toContain("source head");
    expect(limited).toContain("Thread context: no known comment ID");
  });

  it("says when the PR has no earlier review", () => {
    expect(formatEarlierReviews([], [])).toMatch(/^Earlier reviews: none/);
  });

  it("gives each finding's outcome and every report that showed it, then the replies", () => {
    const text = formatEarlierReviews(
      [
        {
          refs: [2],
          reports: [
            { head: "aaaaaaa1111", number: 2, location: "a.ts:3", at: "t1" },
            { head: "ccccccc3333", number: 1, location: "a.ts:5", at: "t3" },
          ],
          severity: "medium",
          location: "a.ts:3",
          claim: "Drops the age.",
          failure: "Stale price.",
          status: "fixed",
          fixedAt: "bbbbbbb2222",
        },
        {
          refs: [1, 5],
          reports: [
            { head: "aaaaaaa1111", number: null, location: "b.ts", at: "t1" },
          ],
          severity: "high",
          location: "b.ts",
          claim: "Leaks a token.",
          trigger: "A failed login.",
          failure: "Credential in logs.",
          status: "open",
          fixedAt: null,
        },
      ],
      [{ author: "casey", at: "2026-11-03T21:14:53Z", body: "1. Fixed." }],
    );
    expect(text).toContain(
      "- F2 [fixed at bbbbbbb] found at aaaaaaa as finding 2 (`a.ts:3`) on t1, then ccccccc as finding 1 (`a.ts:5`) on t3: medium `a.ts:3`: Drops the age. Failure: Stale price.",
    );
    expect(text).toContain(
      "- F1 (also F5) [open] found at aaaaaaa (`b.ts`) on t1: high `b.ts`: Leaks a token. Trigger: A failed login. Failure: Credential in logs.",
    );
    expect(text).toContain("--- casey at 2026-11-03T21:14:53Z\n1. Fixed.");
    expect(text).not.toContain("<reviewed_heads>");
  });

  it("gives the state and replies of each of a finding's threads, oldest first", () => {
    const text = formatEarlierReviews(
      [
        {
          refs: [],
          reports: [
            { head: "aaaaaaa1111", number: 1, location: "a.ts:3", at: "t0" },
          ],
          severity: "medium",
          location: "a.ts:3",
          claim: "Drops the age.",
          failure: "Stale price.",
          status: "open",
          fixedAt: null,
          commentIds: [9, 12],
          threads: [
            {
              resolved: true,
              replies: [
                {
                  author: "casey",
                  at: "t1",
                  body: "Not a defect:\nthe age is kept.",
                },
              ],
            },
            { resolved: false, replies: [] },
          ],
        },
      ],
      [],
    );
    expect(text).toContain("- [open] found at aaaaaaa as finding 1");
    expect(text).toContain(
      "Drops the age. Failure: Stale price.\n  Thread: resolved by unknown.\n  --- casey at t1 in the thread\n  Not a defect:\n  the age is kept.\n  Thread: unresolved.",
    );
  });

  it("lists each earlier review's full head and summary, oldest first, even with no findings", () => {
    const head = "a".repeat(40);
    const text = formatEarlierReviews(
      [],
      [],
      [
        {
          head,
          at: "2026-11-04T06:00:09Z",
          summary: "Medium beyond the cap: c.ts:9.",
        },
        { head, at: "2026-11-04T06:14:08Z", summary: "No new defect." },
      ],
    );
    expect(text).not.toMatch(/^Earlier reviews: none/);
    expect(text).toContain(
      [
        "<reviewed_heads>",
        `<review head="${head}" at="2026-11-04T06:00:09Z">`,
        "Medium beyond the cap: c.ts:9.",
        "</review>",
        `<review head="${head}" at="2026-11-04T06:14:08Z">`,
        "No new defect.",
        "</review>",
        "</reviewed_heads>",
      ].join("\n"),
    );
  });

  it("labels a review that an older version saved and keeps its summary as written", () => {
    const head = "a".repeat(40);
    const legacy = "F1 is fixed.\nMedium beyond the cap: c.ts:9.";
    const text = formatEarlierReviews(
      [],
      [],
      [
        { head, at: "t1", summary: legacy, missing: ["findings", "fixes"] },
        { head, at: "t2", summary: "No new defect.", missing: [] },
      ],
    );
    expect(text).toContain(
      [
        `<review head="${head}" at="t1">`,
        "Incomplete record: an older version of the agent saved this review. That version stored at most 3 findings, without their triggers, and put each further Medium or High finding in the summary. That version recorded no fix verifications, so a fix that the summary describes is not verified.",
        "",
        legacy,
        "</review>",
        `<review head="${head}" at="t2">`,
        "No new defect.",
        "</review>",
      ].join("\n"),
    );
  });

  it("gives what the PR changes from the last review only", () => {
    const head = "a".repeat(40);
    const overview = (purpose: string) => ({
      purpose,
      changes: [{ behavior: "Adds a check." }],
    });
    const text = formatEarlierReviews(
      [],
      [],
      [
        { head, at: "t1", summary: "First.", overview: overview("Old.") },
        { head, at: "t2", summary: "Second.", overview: overview("New.") },
      ],
    );
    expect(text).toContain(
      `<review head="${head}" at="t2">\nSecond.\n\n## What this PR changes\n\nNew.\n\n- Adds a check.`,
    );
    expect(text).not.toContain("Old.");
  });
});

describe("filesChangedSince", () => {
  // Runs the two diffs that checkout_pr runs, in a real repository.
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "changed-since-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      }).trim();
    const commit = (files: Record<string, string | null>, message: string) => {
      for (const [file, text] of Object.entries(files)) {
        if (text === null) git("rm", "-q", file);
        else writeFileSync(join(dir, file), text);
      }
      git("add", "-A");
      git("commit", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    return { git, commit };
  }

  it("keeps the PR's files that changed since the head, and leaves out a merge of the base", () => {
    const { git, commit } = repo();
    commit({ "a.ts": "a", "b.ts": "b", "c.ts": "c" }, "base");
    git("switch", "-q", "-c", "pr");
    const since = commit({ "a.ts": "a1", "b.ts": "b1" }, "reviewed head");
    git("switch", "-q", "main");
    const base = commit({ "c.ts": "c1" }, "main moves");
    git("switch", "-q", "pr");
    git("merge", "-q", "--no-edit", "main");
    const head = commit(
      { "b.ts": "b2", "a.ts": null, "e.ts": "a1" },
      "fix and rename",
    );
    const names = (range: string) =>
      git("diff", "--name-only", "--no-renames", "-z", range);
    const prFiles = `${names(`${base}...${head}`)}\0${names(`${base}...${since}`)}`;
    const changed = filesChangedSince(prFiles, names(`${since}..${head}`));
    expect(changed.sort()).toEqual(["a.ts", "b.ts", "e.ts"]);
    expect(filesChangedSince(prFiles, names(`${head}..${head}`))).toEqual([]);
  });

  it("keeps a file that a later push restored to its base content", () => {
    const { git, commit } = repo();
    const base = commit({ "api.ts": "old", "caller.ts": "call old" }, "base");
    git("switch", "-q", "-c", "pr");
    const since = commit(
      { "api.ts": "new", "caller.ts": "call new" },
      "reviewed head",
    );
    const head = commit({ "api.ts": "old" }, "restore the API");
    const names = (range: string) =>
      git("diff", "--name-only", "--no-renames", "-z", range);
    expect(names(`${base}...${head}`)).not.toContain("api.ts");
    expect(
      filesChangedSince(
        `${names(`${base}...${head}`)}\0${names(`${base}...${since}`)}`,
        names(`${since}..${head}`),
      ),
    ).toEqual(["api.ts"]);
  });
});

describe("parseLocation", () => {
  it("splits a file and its first line", () => {
    expect(parseLocation("packages/db/src/a.ts:42")).toEqual({
      file: "packages/db/src/a.ts",
      line: 42,
    });
    expect(parseLocation("`packages/db/src/a.ts:42-50`")).toEqual({
      file: "packages/db/src/a.ts",
      line: 42,
    });
  });

  it("keeps a location without a line as the file", () => {
    expect(parseLocation("docs/runbook.md")).toEqual({
      file: "docs/runbook.md",
      line: null,
    });
  });
});
