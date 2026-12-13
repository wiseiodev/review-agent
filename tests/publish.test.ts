import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanCliReviews,
  cliReviewsOf,
  currentConfiguration,
  linkCliReviews,
} from "../agent/lib/cli-reviews";
import {
  checkReports,
  inOrder,
  latestReviewsOf,
  requestedHeads,
  reviewedHeads,
  reviewRunning,
  writeCheck,
} from "../agent/lib/db/reviews";
import {
  CHECK_NAME,
  type CheckReport,
  checkGate,
  checkOutput,
  concludeFromCli,
  concludeHead,
  diffLines,
  finishIncompleteReview,
  headTaken,
  openThreads,
  placement,
  postNeutralCheck,
  postNotReviewed,
  postReview,
  queueCheck,
  resolveThreads,
  reviewWaits,
  startCheck,
  unreviewed,
  updateChecks,
  updateOpenChecks,
  waiting,
} from "../agent/lib/publish";
import {
  detailLines,
  findingBody,
  fittedReviewBody,
  formatReport,
  reviewBody,
  unfenced,
} from "../agent/lib/report";
import type { ReviewResult } from "../agent/lib/review";
import { DEFAULT_GATE, readGate } from "../agent/lib/settings";

vi.mock("@vercel/connect", async (original) => ({
  ...(await original<typeof import("@vercel/connect")>()),
  getToken: async () => "token",
}));

vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  readGate: vi.fn(async () => null),
}));

vi.mock("../agent/lib/cli-reviews", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-reviews")>()),
  cleanCliReviews: vi.fn(),
  cliReviewsOf: vi.fn(),
  currentConfiguration: vi.fn(),
  linkCliReviews: vi.fn(),
}));

vi.mock("../agent/lib/db/reviews", () => ({
  checkReports: vi.fn(async () => []),
  latestReviewsOf: vi.fn(async () => []),
  writeCheck: vi.fn(),
  inOrder: vi.fn(),
  requestedHeads: vi.fn(async () => []),
  reviewedHeads: vi.fn(async () => []),
  reviewRunning: vi.fn(async () => false),
  underPrLock: vi.fn(
    async (_repo: string, _pr: number, write: (tx: unknown) => unknown) =>
      write({}),
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const finding = (location: string, severity: "high" | "medium" = "medium") => ({
  severity,
  location,
  defect: `Defect at ${location}.`,
  trigger: "A push.",
  failure: "It fails.",
  proof: "read" as const,
  evidence: "The source lines.",
  fix: "Guard the push.",
});

const result: ReviewResult = {
  headSha: "0123456789abcdef0123456789abcdef01234567",
  score: 3,
  scoreReasons: ["One High finding."],
  findings: [
    finding("src/a.ts:12", "high"),
    finding("src/b.ts:40"),
    finding("docs/c.md:3"),
  ],
  commands: [{ command: "pnpm test", exitCode: 0 }],
  doneWhen: [
    { item: "Reviews | report", status: "met", note: "Line one.\nLine two." },
  ],
  overview: {
    purpose: "Reports lead with the verdict.",
    changes: [{ behavior: "The review shows its head.", verified: "Read." }],
  },
  summary: "Checked the change.",
  checksNotRun: [],
  unavailableContext: [],
};

const patch = [
  "@@ -10,3 +10,4 @@ export function a() {",
  " const x = 1;",
  "-const y = 2;",
  "+const y = 3;",
  "+const z = 4;",
  " return x;",
  "\\ No newline at end of file",
  "@@ -40,2 +41,2 @@",
  " a",
  "+b",
].join("\n");

describe("diffLines", () => {
  it("lists the right-side lines that the patch shows, added and context", () => {
    expect([...diffLines(patch)]).toEqual([10, 11, 12, 13, 41, 42]);
    expect(diffLines(undefined).size).toBe(0);
  });
});

describe("placement", () => {
  const files = new Map([
    ["src/a.ts", diffLines(patch)],
    ["src/b.ts", new Set<number>()],
  ]);

  it("puts a thread on a line the diff shows, on a changed file, or only in the summary", () => {
    expect(placement("src/a.ts:12", files)).toBe("line");
    expect(placement("src/a.ts:30", files)).toBe("file");
    expect(placement("src/a.ts", files)).toBe("file");
    expect(placement("src/b.ts:40", files)).toBe("file");
    expect(placement("docs/c.md:3", files)).toBe("summary");
  });
});

describe("openThreads", () => {
  it("keeps a repeat in its earlier thread only while that thread is unresolved", () => {
    const threads = new Map([
      [101, { resolved: false }],
      [102, { resolved: true }],
    ]);
    const open = openThreads(
      [
        { position: 1, earlierThreads: [101] },
        { position: 2, earlierThreads: [102] },
        { position: 3, earlierThreads: [] },
        { position: 4, earlierThreads: [103, 101] },
      ],
      threads,
    );
    expect([...open]).toEqual([
      [1, 101],
      [4, 101],
    ]);
  });
});

describe("findingBody", () => {
  it("names the finding's reference, which later reports of the defect keep", () => {
    const lines = findingBody(result.findings[0], result.headSha, 7).split(
      "\n",
    );
    expect(lines[0]).toBe(
      "**F7 · High** · `src/a.ts:12`: Defect at src/a.ts:12.",
    );
    // The problem leads, then the trigger, impact, evidence, and fix
    // direction.
    expect(lines.slice(1, 6)).toEqual([
      "",
      "- Trigger: A push.",
      "- Impact: It fails.",
      "- Evidence (read from the code, not reproduced): The source lines.",
      "- Fix direction: Guard the push.",
    ]);
    expect(lines.at(-1)).toContain(
      "Found in the review of `0123456`. Each later report of this defect keeps its reference, F7. Answer in this thread.",
    );
    const unnumbered = findingBody(result.findings[0], result.headSha);
    expect(unnumbered.startsWith("**High** · `src/a.ts:12`")).toBe(true);
    expect(unnumbered).toContain(
      "Found in the review of `0123456`. Answer in this thread.",
    );
  });
});

describe("a text that would open a code block", () => {
  it.each([
    "a\n```ts\nb",
    "```ts\nb",
    "a\n~~~~~\nb",
    "```\na\n```\n```\nb",
    "````\na\n```",
    "- a\n\n\t```\n\tb",
    "a\r```\rb",
    "<pre>\n```\n</pre>",
    "a\n```ts\nb\nNot blocking: src/b.ts:4 — c",
  ])("shows its fences as characters in each report: %j", (text) => {
    const next: ReviewResult = {
      ...result,
      scoreReasons: [text],
      findings: [{ ...result.findings[0], defect: text }],
      overview: { ...result.overview, purpose: text },
      summary: text,
    };
    const review = reviewBody(next, "o/r", 1, new Map([[1, "line" as const]]));
    const check = checkOutput(
      { ...next, repo: "o/r", pr: 1, reviewId: null },
      "m",
      null,
      null,
    ).summary;
    // The copied repair instructions keep the text as it is.
    expect(review).toContain(`Problem: ${text}\n`);
    const reports = [
      findingBody(next.findings[0], next.headSha),
      review.split("<details><summary>Copy repair")[0],
      review.split("## Summary")[1],
      check,
      formatReport(next),
    ];
    for (const report of reports) {
      expect(report).not.toMatch(/(?<!\\)(```|~~~)/);
    }
  });

  it("leaves a text without three in a row as it is", () => {
    const text = "  Use `a` and ``b ` c`` ~~here~~  ";
    expect(unfenced(text)).toBe(text);
  });
});

describe("reviewBody", () => {
  it("links a repeat's open thread and gives a finding outside the PR's files in full", () => {
    const body = reviewBody(
      result,
      "acme/shop",
      7,
      new Map<number, "line" | "file" | "summary" | number>([
        [1, "line"],
        [2, 555],
        [3, "summary"],
      ]),
      new Map([
        [1, 7],
        [2, 3],
      ]),
    );
    expect(body.split("\n")[0]).toBe("0123456 · Merge confidence: 3/5");
    expect(body).toContain(
      "1. **F7 · High — `src/a.ts:12`**: Defect at src/a.ts:12. See its thread.",
    );
    // The open thread can predate the fix direction, so a repeat gives this
    // review's facts too.
    expect(body).toContain(
      [
        "2. **F3 · Medium — `src/b.ts:40`**: Defect at src/b.ts:40. Repeats [an open thread](https://github.com/acme/shop/pull/7#discussion_r555).",
        "   - Trigger: A push.",
        "   - Impact: It fails.",
        "   - Evidence (read from the code, not reproduced): The source lines.",
        "   - Fix direction: Guard the push.",
      ].join("\n"),
    );
    expect(body).toContain("See its thread.\n2. **F3");
    expect(body).toContain(
      "3. **Medium — [`docs/c.md:3`](https://github.com/acme/shop/blob/0123456789abcdef0123456789abcdef01234567/docs/c.md#L3)**: Defect at docs/c.md:3.\n   - Trigger: A push.",
    );
  });

  it("leads with the verdict and what the PR changes, and collapses the Done-when table and the commands", () => {
    const body = reviewBody(result, "acme/shop", 7, new Map());
    expect(body).toMatch(
      /^0123456 · Merge confidence: 3\/5\n- One High finding\.\n\n## What this PR changes\n\nReports lead with the verdict\.\n\n- The review shows its head\. \*\*Verified:\*\* Read\.\n\n## Findings\n/,
    );
    expect(body).toMatch(
      /## Findings[\s\S]*## Summary\n\nChecked the change\.\n\n<details>/,
    );
    expect(
      body.endsWith(
        [
          "<details><summary>Done-when items and commands</summary>",
          "",
          "| Status | Item | Note |",
          "| --- | --- | --- |",
          "| met | Reviews \\| report | Line one. Line two. |",
          "",
          "- `pnpm test` exited 0",
          "",
          "</details>",
        ].join("\n"),
      ),
    ).toBe(true);
  });

  it("gives what the PR changes when the review finds no defect", () => {
    const clean = { ...result, score: 5, scoreReasons: [], findings: [] };
    const body = reviewBody(clean, "acme/shop", 7, new Map());
    expect(body).toMatch(
      /^0123456 · Merge confidence: 5\/5\n\n## What this PR changes\n\nReports lead with the verdict\./,
    );
    expect(body).toContain("## Findings\n\nNo Medium or High finding.");
  });
});

describe("a later review and its repair instructions", () => {
  const repo = "acme/shop";
  const since = {
    head: "f".repeat(40),
    fixed: [
      {
        refs: [2],
        location: "src/a.ts:4",
        severity: "high" as const,
        claim: "Charges twice.",
        evidence: "The guard is there.",
      },
    ],
    repeated: [{ refs: [3], location: "src/a.ts:5" }],
    fresh: [{ refs: [], location: "docs/c.md:3" }],
    unreported: [
      { refs: [1], location: "src/a.ts:6", dismissed: true },
      { refs: [4], location: "src/a.ts:7", dismissed: false },
    ],
  };
  const where = new Map<number, "line" | "file" | "summary" | number>();
  const body = (report: ReviewResult, records = {}, refs = new Map()) =>
    reviewBody(report, repo, 7, where, refs, undefined, records);

  it("says what changed since the last review, before what the PR changes", () => {
    expect(body(result, { since })).toContain(
      [
        "- One High finding.",
        "",
        "## Since the last review",
        "",
        "Last reviewed head: `fffffff`.",
        "",
        "- **Fixed:**",
        "  - F2 · High `src/a.ts:4`: Charges twice. Evidence of the fix: The guard is there.",
        "- **Still open:** F3",
        "- **New:** `docs/c.md:3`",
        "- **Not reported again, no verified fix:** F1 (dismissed), F4",
        "",
        "## What this PR changes",
      ].join("\n"),
    );
    const empty = {
      head: since.head,
      fixed: [],
      repeated: [],
      fresh: [],
      unreported: [],
    };
    for (const records of [{}, { since: null }, { since: empty }]) {
      expect(body(result, records)).not.toContain("Since the last review");
    }
  });

  it("gives one block with each finding's facts and a repeat's failing checks", () => {
    const fenced = "Run:\n```sh\npnpm test\n```\n````";
    const report: ReviewResult = {
      ...result,
      findings: [
        { ...result.findings[0], evidence: fenced },
        { ...result.findings[1], failingChecks: [2] },
      ],
    };
    const records = { failing: new Map([[2, ["A retry charges once."]]]) };
    const full = body(report, records, new Map([[1, 7]]));
    const block = full.slice(
      full.indexOf("<details><summary>Copy repair instructions"),
      full.indexOf("## Summary"),
    );
    expect(block).toContain("\n`````text\n");
    expect(block).toContain("\n`````\n\n</details>");
    expect(block).toContain(
      `Repair instructions for pull request #7 of ${repo}, from the review of head ${report.headSha}.`,
    );
    expect(block).toContain("F7 · High · src/a.ts:12\nProblem: ");
    expect(block).toContain(fenced);
    expect(block).toContain(
      "- Still failing: closing check 2 of this finding's first report:\n  2. A retry charges once.",
    );
    expect(body(report)).toContain(
      "closing check 2 of this finding's first report.\n",
    );
    expect(body({ ...report, findings: [] })).not.toContain(
      "repair instructions",
    );
  });

  // A fence that a fact leaves open must end with its list item, or it hides
  // the block and each later section.
  it("keeps each later line of a fact inside its list item", () => {
    const open = {
      ...result,
      findings: [{ ...result.findings[0], evidence: "Run:\n```\nnull" }],
    };
    expect(body(open)).toContain(": Run:\n     ```\n     null\n");
  });

  it("names both references of one joined defect as one", () => {
    const joined = {
      ...since,
      unreported: [{ refs: [1, 4], location: "a.ts:6", dismissed: false }],
    };
    expect(body(result, { since: joined })).toContain(
      "- **Not reported again, no verified fix:** F1 (also F4)",
    );
  });

  it("leaves out the block before it shortens a finding", () => {
    const long = {
      ...result,
      findings: [{ ...result.findings[0], evidence: "x".repeat(40_000) }],
    };
    const fitted = fittedReviewBody(long, repo, 7, where, new Map());
    expect(fitted).toContain(
      "GitHub's size limit left out the block of repair instructions.",
    );
    expect(fitted).not.toContain("<summary>Copy repair instructions");
    expect(fitted).toContain("x".repeat(40_000));
    expect(fitted).not.toContain("size limit shortened");
  });

  it("labels the evidence and lists the checks that could not run, and leaves both out of an older record", () => {
    const next: ReviewResult = {
      ...result,
      checksNotRun: [{ check: "A live\ncharge.", reason: "Stripe is a fake." }],
      unavailableContext: [{ source: "linear", reason: "No login." }],
    };
    expect(formatReport(next)).toContain(
      "## Checks that could not run\n\n- **A live charge:** Stripe is a fake.\n\n## Unavailable context",
    );
    expect(detailLines(next).join("\n")).toContain(
      "## Checks that could not run",
    );
    const { proof: _, ...unlabeled } = result.findings[0];
    const { checksNotRun: __, ...older } = { ...next, findings: [unlabeled] };
    const old = formatReport(older as ReviewResult);
    expect(old).toContain("- Evidence: The source lines.");
    expect(old).not.toContain("could not run");
  });
});

describe("checkOutput", () => {
  const advisory = { mode: "advisory", blockSeverity: "high" } as const;
  const blocking = { mode: "blocking", blockSeverity: "high" } as const;
  // The High finding has its own thread. The others do not. The last finding
  // has no reference, as when the review records could not number it.
  const report: CheckReport = {
    ...result,
    repo: "acme/shop",
    pr: 7,
    reviewId: 42,
    findings: result.findings.map((f, i) => ({
      ...f,
      ref: [7, 3, null][i],
      thread: i === 0 ? 901 : null,
    })),
  };

  it("gives only the verdict, the gate, a link to the PR review, the model and the cost", () => {
    const { title, summary, conclusion } = checkOutput(
      report,
      "openai/gpt-6.1-terra",
      0.234,
      advisory,
    );
    expect(title).toBe("Merge confidence 3/5: 1 High, 2 Medium");
    expect(conclusion).toBe("neutral");
    expect(summary).toBe(
      [
        "**`0123456` · Merge confidence 3/5: 1 High, 2 Medium**",
        "",
        "Gate: advisory. This check does not block the merge.",
        "",
        "[Full review](https://github.com/acme/shop/pull/7#pullrequestreview-42): what the PR changes, each finding, the reasons for the score, the Done-when items, and the commands.",
        "",
        "Model: `openai/gpt-6.1-terra` · Cost: $0.23",
      ].join("\n"),
    );
  });

  it("labels a review that an older version saved, with or without a PR review", () => {
    const note =
      "Incomplete record: an older version of the agent saved this review. That version recorded no fix verifications, so a fix that the summary describes is not verified.";
    const short = checkOutput(
      { ...report, missing: ["fixes"] },
      "m",
      null,
      advisory,
    ).summary;
    expect(short).toContain(
      `Gate: advisory. This check does not block the merge.\n\n${note}\n\n[Full review]`,
    );
    const full = checkOutput(
      { ...report, reviewId: null, missing: ["fixes"] },
      "m",
      null,
      advisory,
    ).summary;
    expect(full).toContain(
      `${note}\n\nNo PR review was recorded for this head, so this check gives the review in full.`,
    );
    expect(full).toContain("## Summary\n\nChecked the change.");
  });

  it("gives the review in full when no PR review was recorded", () => {
    const { summary } = checkOutput(
      { ...report, reviewId: null },
      "m",
      null,
      advisory,
    );
    expect(summary).toContain(
      "No PR review was recorded for this head, so this check gives the review in full.\n- One High finding.\n\n## What this PR changes\n\nReports lead with the verdict.",
    );
    expect(summary).toContain(
      [
        "- **F7 · High** `src/a.ts:12`: Defect at src/a.ts:12.",
        "  - Trigger: A push.",
        "  - Impact: It fails.",
        "  - Evidence (read from the code, not reproduced): The source lines.",
        "  - Fix direction: Guard the push.",
      ].join("\n"),
    );
    expect(summary).toContain(
      "- **Medium** `docs/c.md:3`: Defect at docs/c.md:3.",
    );
    // A record saved before WEB-25 has no trigger, and one saved before
    // WEB-34 has no fix direction.
    const old = checkOutput(
      {
        ...report,
        reviewId: null,
        findings: [{ ...report.findings[0], trigger: null, fix: null }],
      },
      "m",
      null,
      advisory,
    ).summary;
    expect(old).toContain(
      "Defect at src/a.ts:12.\n  - Impact: It fails.\n  - Evidence (read from the code, not reproduced): The source lines.\n\n## Summary",
    );
    expect(summary).toContain(
      "| met | Reviews \\| report | Line one. Line two. |",
    );
    expect(summary).toContain("## Summary\n\nChecked the change.");
    expect(summary).toContain("- `pnpm test` exited 0");
    expect(summary).not.toContain("[Full review]");
  });

  it("names the context that the review could not use, in the PR review and in a check without one", () => {
    const unavailableContext: ReviewResult["unavailableContext"] = [
      { source: "linear", reason: "The PR names no Linear issue." },
    ];
    const section =
      "## Summary\n\nChecked the change.\n\n## Unavailable context\n\n- **Linear issue:** The PR names no Linear issue.\n\n<details>";
    expect(
      reviewBody(
        { ...result, unavailableContext },
        "acme/review-agent",
        7,
        new Map(),
      ),
    ).toContain(section);
    // A dismissal concludes the check again from the record, which stores it.
    expect(
      checkOutput(
        { ...report, reviewId: null, unavailableContext },
        "m",
        null,
        advisory,
      ).summary,
    ).toContain(section);
  });

  it("fails in blocking mode and lists each blocking finding with its thread", () => {
    const { title, summary, conclusion } = checkOutput(
      report,
      "openai/gpt-6.1-terra",
      0.234,
      blocking,
    );
    expect(conclusion).toBe("failure");
    expect(title).toBe("Blocked · Merge confidence 3/5: 1 High, 2 Medium");
    expect(summary).toContain(
      "Gate: blocking at High. 1 undismissed finding at High blocks the merge.",
    );
    expect(summary).toContain("`@review-agent dismiss <reason>`");
    expect(summary).toContain(
      "- **F7 · High** [`src/a.ts:12`](https://github.com/acme/shop/pull/7#discussion_r901): Defect at src/a.ts:12.",
    );
    expect(summary).not.toContain("src/b.ts:40");

    const medium = { mode: "blocking", blockSeverity: "medium" } as const;
    const all = checkOutput(report, "m", null, medium).summary;
    expect(all).toContain(
      "3 undismissed findings at Medium or above block the merge.",
    );
    expect(all).toContain(
      "- **F3 · Medium** `src/b.ts:40`: Defect at src/b.ts:40.",
    );
  });

  it("passes in blocking mode once each blocking finding is dismissed", () => {
    const dismissed = {
      ...report,
      findings: report.findings.map((f) =>
        f.severity === "high"
          ? {
              ...f,
              dismissed: { by: "robin", reason: "Intended | by design." },
            }
          : f,
      ),
    };
    const { title, summary, conclusion } = checkOutput(
      dismissed,
      "m",
      null,
      blocking,
    );
    expect(conclusion).toBe("success");
    expect(title).toBe("Merge confidence 3/5: 0 High, 2 Medium, 1 dismissed");
    expect(summary).toContain(
      "Gate: blocking at High. No undismissed finding at High, so this check passes.",
    );
    expect(summary).not.toContain("Defect at");
  });

  it("passes while reviews are off, and still gates when the budget is spent", () => {
    const gate = (skip: "off" | "budget") =>
      checkGate({ ...DEFAULT_GATE, mode: "blocking", skip });
    const off = checkOutput(report, "m", null, gate("off"));
    expect(off.conclusion).toBe("neutral");
    expect(off.summary).toContain(
      "Gate: off. This check does not block the merge.",
    );
    expect(checkOutput(report, "m", null, gate("budget")).conclusion).toBe(
      "failure",
    );
  });

  it("passes a review whose gate could not be read", () => {
    const { summary, conclusion } = checkOutput(report, "m", null, null);
    expect(conclusion).toBe("neutral");
    expect(summary).toContain(
      "Gate: the review records could not be read, so this check does not block the merge.",
    );
  });
});

describe("postReview", () => {
  it("posts file-level threads when GitHub refuses an inline comment", async () => {
    const calls: {
      method: string;
      url: string;
      body?: Record<string, unknown>;
    }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.includes("/files?")) {
        return Response.json([
          { filename: "src/a.ts", patch },
          { filename: "src/b.ts", patch: "@@ -1 +1 @@\n+x" },
        ]);
      }
      if (url.endsWith("/reviews") && body.comments.length > 0) {
        return new Response("Line could not be resolved", { status: 422 });
      }
      if (url.endsWith("/reviews")) return Response.json({ id: 9 });
      return Response.json({ id: 1000 + calls.length });
    });

    const { threads, failed } = await postReview({
      repo: "acme/shop",
      pr: 7,
      result,
      open: new Map([[2, 555]]),
      refs: new Map([[1, 7]]),
      threadLimit: 3,
    });

    const posts = calls.filter((c) => c.method === "POST");
    expect(
      posts.map((c) => c.url.replace("https://api.github.com", "")),
    ).toEqual([
      "/repos/acme/shop/pulls/7/reviews",
      "/repos/acme/shop/pulls/7/reviews",
      "/repos/acme/shop/pulls/7/comments",
    ]);
    expect(posts[1].body?.body).toContain("1. **F7 · High — `src/a.ts:12`**");
    expect(posts[2].body).toMatchObject({
      path: "src/a.ts",
      subject_type: "file",
    });
    expect(
      String(posts[2].body?.body).startsWith("**F7 · High** · `src/a.ts:12`"),
    ).toBe(true);
    expect([...threads].sort()).toEqual([
      [1, 1004],
      [2, 555],
    ]);
    expect(failed).toBe(0);
  });

  it("keeps the threads already posted when a later write fails", async () => {
    const twoFiles: ReviewResult = {
      ...result,
      findings: [finding("src/a.ts:30"), finding("src/b.ts:40")],
    };
    let comments = 0;
    let body = "";
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/files?")) {
        return Response.json([
          { filename: "src/a.ts", patch },
          { filename: "src/b.ts", patch },
        ]);
      }
      if (url.endsWith("/reviews")) {
        body = JSON.parse(String(init?.body)).body;
        return Response.json({ id: 9 });
      }
      comments++;
      return comments === 1
        ? Response.json({ id: 2001 })
        : new Response("Server error", { status: 502 });
    });

    const { threads, failed } = await postReview({
      repo: "acme/shop",
      pr: 7,
      result: twoFiles,
      open: new Map(),
      threadLimit: 3,
    });

    expect([...threads]).toEqual([[1, 2001]]);
    expect(failed).toBe(1);
    // A file-level thread posts after the review, so the review's body gives
    // each such finding's facts, also the one whose thread failed.
    for (const at of ["src/a.ts:30", "src/b.ts:40"]) {
      expect(body).toContain(
        `**Medium — \`${at}\`**: Defect at ${at}. See its thread.\n   - Trigger: A push.\n   - Impact: It fails.\n   - Evidence (read from the code, not reproduced): The source lines.\n   - Fix direction: Guard the push.`,
      );
    }
  });

  // A repeat keeps its open thread outside the limit, and the review's
  // body gives each finding past the limit in full.
  describe("at the repository's thread limit", () => {
    const limited: ReviewResult = {
      ...result,
      findings: [
        finding("src/a.ts:12", "high"),
        finding("src/b.ts:40"),
        finding("src/a.ts:30"),
        finding("src/a.ts:13", "high"),
        finding("docs/c.md:3"),
      ],
    };
    const publish = async (threadLimit: number) => {
      const posts: { url: string; body: Record<string, unknown> }[] = [];
      let inline: { body: string }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/files?")) {
          return Response.json([
            { filename: "src/a.ts", patch },
            { filename: "src/b.ts", patch },
          ]);
        }
        if (url.includes("/reviews/9/comments")) {
          return Response.json(inline.map((c, i) => ({ id: 3000 + i, ...c })));
        }
        const body = JSON.parse(String(init?.body));
        posts.push({ url, body });
        if (url.endsWith("/reviews")) {
          inline = body.comments;
          return Response.json({ id: 9 });
        }
        return Response.json({ id: 4000 + posts.length });
      });
      const posted = await postReview({
        repo: "acme/shop",
        pr: 7,
        result: limited,
        open: new Map([[2, 555]]),
        threadLimit,
      });
      const [review, ...files] = posts;
      return { ...posted, review: review.body, files };
    };

    it("opens new threads up to the limit, in report order", async () => {
      const { threads, failed, review, files } = await publish(2);
      expect(review.comments).toMatchObject([{ path: "src/a.ts", line: 12 }]);
      expect(files.map((f) => f.body.path)).toEqual(["src/a.ts"]);
      expect([...threads].sort()).toEqual([
        [1, 3000],
        [2, 555],
        [3, 4002],
      ]);
      expect(failed).toBe(0);
      const body = String(review.body);
      expect(body).toContain("3. **Medium — `src/a.ts:30`**: ");
      expect(body).toContain(
        "4. **High — [`src/a.ts:13`](https://github.com/acme/shop/blob/0123456789abcdef0123456789abcdef01234567/src/a.ts#L13)**",
      );
      expect(body).toContain("   - Trigger: A push.");
    });

    it("opens no thread at 0, and a repeat still links its open thread", async () => {
      const { threads, review, files } = await publish(0);
      expect(review.comments).toEqual([]);
      expect(files).toEqual([]);
      expect([...threads]).toEqual([[2, 555]]);
      const body = String(review.body);
      expect(body).toContain("Repeats [an open thread]");
      for (const location of ["src/a.ts:12", "src/a.ts:30", "src/a.ts:13"]) {
        expect(body).toContain(`[\`${location}\`](https://github.com/`);
      }
    });

    // GitHub refuses a PR review body over 65,536 characters.
    const post = async (body: ReviewResult) => {
      let posted = "";
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.includes("/files?")) return Response.json([]);
        posted = JSON.parse(String(init?.body)).body;
        return Response.json({ id: 9 });
      });
      const { reviewId } = await postReview({
        repo: "acme/shop",
        pr: 7,
        result: body,
        open: new Map(),
        threadLimit: 0,
      });
      expect(reviewId).toBe(9);
      expect(posted.length).toBeLessThanOrEqual(65_536);
      return posted;
    };

    it("shortens long findings so that every finding stays in the body", async () => {
      const long = {
        ...finding("docs/c.md:3", "high"),
        evidence: "x".repeat(10_000),
      };
      const posted = await post({ ...result, findings: Array(8).fill(long) });
      for (let n = 1; n <= 8; n++) {
        expect(posted).toContain(`${n}. **High — [\`docs/c.md:3\`]`);
      }
      expect(posted.match(/ {3}- Trigger: A push\./g)).toHaveLength(8);
      expect(posted).toContain(
        `   - Evidence (read from the code, not reproduced): ${"x".repeat(1_999)}…\n`,
      );
      expect(posted).toContain(
        "GitHub's size limit shortened the trigger, impact, evidence, and fix direction",
      );
      expect(posted).toContain("## Summary\n\nChecked the change.");
      expect(posted).not.toContain("cut this review");
    });

    it("cuts a body that is still too long without splitting a character", async () => {
      for (const start of ["", "a"]) {
        const posted = await post({
          ...result,
          summary: start + "😀".repeat(40_000),
        });
        expect(posted.isWellFormed()).toBe(true);
        expect(posted).toMatch(
          /\n\nGitHub's size limit cut this review here\.$/,
        );
      }
    });
  });
});

describe("the check run of an accepted review", () => {
  const repo = "acme/shop";
  const head = "a".repeat(40);
  const run = (id: number, status: string, slug = "review-agent") => ({
    id,
    status,
    app: { slug },
  });

  // Answers the read of the head's check runs and of the open PRs, and
  // records each write. A write fails with `writeStatus` when it is set.
  // `others` gives the check runs of another commit, by its SHA.
  function github(
    runs: unknown[] | Response,
    writeStatus?: number,
    others: Record<string, unknown[] | Response> = {},
  ) {
    const writes: [string, string, unknown][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!init?.method) {
        if (url.includes("/pulls?state=open")) {
          return Response.json([{ number: 7, head: { sha: head } }]);
        }
        const other = Object.entries(others).find(([sha]) =>
          url.includes(`/commits/${sha}/`),
        )?.[1];
        if (other) {
          return other instanceof Response
            ? other
            : Response.json({ check_runs: other });
        }
        return runs instanceof Response
          ? runs
          : Response.json({ check_runs: runs });
      }
      writes.push([
        init.method,
        url.replace("https://api.github.com", ""),
        JSON.parse(String(init.body)),
      ]);
      return writeStatus
        ? new Response("", { status: writeStatus })
        : Response.json({ id: 77 });
    });
    return writes;
  }

  it("keeps the queued run of a review whose start fails, so the turn still concludes it", async () => {
    github([run(9, "queued")], 502);

    expect((await startCheck(repo, head)).id).toBe(9);
  });

  it("passes the queued run behind a review without a result when reviews are paused", async () => {
    // Read once for the change, and again under the PR's lock.
    for (let i = 0; i < 2; i++) {
      vi.mocked(readGate).mockResolvedValueOnce({
        ...DEFAULT_GATE,
        skip: "paused",
      });
    }
    vi.mocked(latestReviewsOf).mockResolvedValueOnce([
      { id: "review-1", headSha: head, checkRunId: 5 },
    ]);
    const writes = github([run(5, "in_progress"), run(9, "queued")]);

    expect(await updateOpenChecks(repo)).toEqual({
      updated: [head],
      failed: 0,
    });
    expect(writes).toEqual(
      [5, 9].map((id) => [
        "PATCH",
        `/repos/${repo}/check-runs/${id}`,
        expect.objectContaining({
          status: "completed",
          conclusion: "neutral",
          output: unreviewed("paused"),
        }),
      ]),
    );
  });

  it("keeps a check that a review concluded under the PR's lock when reviews are paused", async () => {
    for (let i = 0; i < 2; i++) {
      vi.mocked(readGate).mockResolvedValueOnce({
        ...DEFAULT_GATE,
        skip: "paused",
      });
    }
    vi.mocked(latestReviewsOf).mockResolvedValueOnce([
      { id: "review-1", headSha: head, checkRunId: 5 },
    ]);
    // No result when the change read the review, and a result under the lock.
    vi.mocked(checkReports)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "review-1" } as Awaited<ReturnType<typeof checkReports>>[number],
      ]);
    const writes = github([run(5, "completed"), run(9, "queued")]);

    expect(await updateOpenChecks(repo)).toEqual({ updated: [], failed: 0 });
    expect(writes).toEqual([]);
  });

  describe("a review's conclusion on the head's newer run", () => {
    // The head's latest review, with a High finding, concluded on run 5.
    const record = {
      id: "review-1",
      repo,
      pr: 7,
      checkRunId: 5,
      reviewerModel: "model",
      costUsd: 1,
      report: {
        ...result,
        headSha: head,
        repo,
        pr: 7,
        reviewId: 3,
        missing: [],
        findings: result.findings.map((f) => ({
          ...f,
          ref: null,
          thread: null,
          dismissed: null,
        })),
      },
    } as Awaited<ReturnType<typeof checkReports>>[number];
    const blocking = { ...DEFAULT_GATE, mode: "blocking" as const };
    const paused = {
      ...DEFAULT_GATE,
      mode: "paused" as const,
      skip: "paused" as const,
    };

    // A case that returns before it reads the latest review leaves no answer
    // behind for the next case.
    afterEach(() => {
      vi.mocked(latestReviewsOf).mockImplementation(async () => []);
    });

    it.each([
      ["a completed newer run", blocking, "completed", "review-1", [5, 9]],
      [
        "a queued newer run under an active gate",
        blocking,
        "queued",
        "review-1",
        [5],
      ],
      ["a queued newer run while paused", paused, "queued", "review-1", [5, 9]],
      ["a newer run of a later review", blocking, "completed", "review-2", [5]],
    ] as const)(
      "concludes %s as GitHub reads it",
      async (_case, gate, status, latestId, runs) => {
        vi.mocked(checkReports).mockResolvedValueOnce([record]);
        vi.mocked(writeCheck).mockImplementationOnce(async (_review, write) =>
          write(record, {} as Parameters<typeof write>[1]),
        );
        vi.mocked(readGate).mockResolvedValueOnce(gate);
        vi.mocked(latestReviewsOf).mockImplementation(async () => [
          { id: latestId, headSha: head, checkRunId: 9 },
        ]);
        const writes = github([run(5, "completed"), run(9, status)]);
        const conclusion = gate === paused ? "neutral" : "failure";

        expect(await updateChecks(["review-1"])).toEqual({
          updated: [{ reviewId: "review-1", headSha: head, conclusion }],
          failed: 0,
        });
        expect(writes).toEqual(
          runs.map((id) => [
            "PATCH",
            `/repos/${repo}/check-runs/${id}`,
            expect.objectContaining({ status: "completed", conclusion }),
          ]),
        );
      },
    );

    // The PR lock's transaction, which writeCheck gives its write.
    const tx = {} as Parameters<Parameters<typeof writeCheck>[1]>[1];
    function concludes(gate: typeof blocking) {
      vi.mocked(checkReports).mockResolvedValueOnce([record]);
      vi.mocked(writeCheck).mockImplementationOnce(async (_review, write) =>
        write(record, tx),
      );
      vi.mocked(readGate).mockResolvedValueOnce(gate);
      vi.mocked(latestReviewsOf).mockImplementation(async () => [
        { id: "review-1", headSha: head, checkRunId: 5 },
      ]);
    }

    it("gives a re-review's passed run the block of the head's latest review", async () => {
      concludes(blocking);
      vi.mocked(latestReviewsOf).mockClear();
      // Run 9 is the queued run of a re-review that never started, passed.
      const writes = github([run(5, "completed"), run(9, "completed")]);

      await concludeHead(repo, head);

      // The head's newer run is read on the lock's transaction.
      expect(vi.mocked(latestReviewsOf).mock.calls).toEqual([
        [repo, [head]],
        [repo, [head], tx],
      ]);
      expect(writes).toEqual(
        [5, 9].map((id) => [
          "PATCH",
          `/repos/${repo}/check-runs/${id}`,
          expect.objectContaining({ conclusion: "failure" }),
        ]),
      );
    });

    it("counts a failed update of the newer run and keeps the review's conclusion", async () => {
      concludes(blocking);
      const writes: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (!init?.method) {
          return Response.json({
            check_runs: [run(5, "completed"), run(9, "completed")],
          });
        }
        writes.push(url.replace("https://api.github.com", ""));
        return url.endsWith("/check-runs/9")
          ? new Response("", { status: 502 })
          : Response.json({});
      });

      expect(await updateChecks(["review-1"])).toEqual({
        updated: [
          { reviewId: "review-1", headSha: head, conclusion: "failure" },
        ],
        failed: 1,
      });
      expect(writes).toEqual([
        `/repos/${repo}/check-runs/5`,
        `/repos/${repo}/check-runs/9`,
      ]);
    });
  });

  it("starts the review on the head's queued run", async () => {
    const writes = github([
      run(9, "queued"),
      run(5, "completed"),
      run(12, "queued", "another-app"),
    ]);

    expect((await startCheck(repo, head)).id).toBe(9);
    expect(writes).toEqual([
      [
        "PATCH",
        `/repos/${repo}/check-runs/9`,
        expect.objectContaining({
          status: "in_progress",
          output: expect.objectContaining({ title: "Reviewing" }),
        }),
      ],
    ]);
  });

  it("starts a new run when the head's newest run is not queued or cannot be read", async () => {
    for (const runs of [
      [run(9, "queued"), run(11, "completed")],
      [],
      new Response("", { status: 502 }),
    ]) {
      const writes = github(runs);

      expect((await startCheck(repo, head)).id).toBe(77);
      expect(writes).toEqual([
        [
          "POST",
          `/repos/${repo}/check-runs`,
          expect.objectContaining({
            name: CHECK_NAME,
            head_sha: head,
            status: "in_progress",
          }),
        ],
      ]);
    }
  });

  it("queues one run for the reviews that wait on a head", async () => {
    let writes = github([run(5, "completed")]);

    expect(await queueCheck(repo, head, waiting(null))).toBe(77);
    expect(writes).toEqual([
      [
        "POST",
        `/repos/${repo}/check-runs`,
        {
          name: CHECK_NAME,
          head_sha: head,
          status: "queued",
          started_at: expect.any(String),
          output: {
            title: "Queued: waiting for the reviewer to start",
            summary: expect.stringContaining("accepted a review of this head"),
          },
        },
      ],
    ]);

    writes = github([run(9, "queued")]);
    expect(await queueCheck(repo, head, waiting("c".repeat(40)))).toBeNull();
    expect(writes).toEqual([]);
  });

  // An abandoned queued run hides a head for at most an hour.
  it("counts a recent queued run as a waiting review, and not an abandoned one", async () => {
    const queuedAt = (minutes: number) => ({
      ...run(9, "queued"),
      started_at: new Date(Date.now() - minutes * 60_000).toISOString(),
    });

    github([queuedAt(5)]);
    expect(await reviewWaits(repo, head)).toBe(true);

    github([queuedAt(61)]);
    expect(await reviewWaits(repo, head)).toBe(false);

    github([run(9, "completed")]);
    expect(await reviewWaits(repo, head)).toBe(false);

    // A run whose review was never sent holds the head for 5 minutes only.
    const unsent = (minutes: number) => ({
      ...queuedAt(minutes),
      external_id: "open-review-unsent",
    });
    github([unsent(4)]);
    expect(await reviewWaits(repo, head)).toBe(true);

    github([unsent(6)]);
    expect(await reviewWaits(repo, head)).toBe(false);

    github([{ ...unsent(6), external_id: "open-review-sent" }]);
    expect(await reviewWaits(repo, head)).toBe(true);
  });

  // A clean CLI review of the head's tree and base concludes the head, so the
  // PR review that would repeat it does not start.
  describe("a head that a clean CLI review covers", () => {
    const cli = "c597de6c-949b-4367-841a-e98db01fcfef";
    const cliRun = {
      ...run(12, "completed"),
      external_id: `cli-review:${cli}`,
    };
    // What the delivery's link compared the head as.
    const compared = {
      headSha: head,
      treeSha: "d".repeat(40),
      baseSha: "b".repeat(40),
    };
    const covering = [{ id: cli }] as never;
    const clean = (...ids: string[]) =>
      vi.mocked(cleanCliReviews).mockReturnValue(ids);
    beforeEach(() => {
      vi.mocked(cliReviewsOf).mockReset().mockResolvedValue(covering);
      vi.mocked(currentConfiguration).mockReset().mockResolvedValue("hash");
      vi.mocked(cleanCliReviews).mockReset();
      clean(cli);
      vi.mocked(linkCliReviews).mockReset().mockResolvedValue(compared);
      vi.mocked(reviewedHeads).mockReset().mockResolvedValue([]);
      vi.mocked(reviewRunning).mockReset().mockResolvedValue(false);
      vi.mocked(requestedHeads).mockReset().mockResolvedValue([]);
      vi.mocked(inOrder)
        .mockReset()
        .mockImplementation(async (_repo, _pr, send) =>
          send({} as never, true),
        );
    });

    it("posts a completed check that links the CLI review and concludes under the gate", async () => {
      vi.mocked(readGate).mockResolvedValueOnce({
        ...DEFAULT_GATE,
        mode: "blocking",
      });
      const blocking = github([]);

      expect(await concludeFromCli(repo, 7, head, compared)).toBe(cli);
      expect(blocking).toEqual([
        [
          "POST",
          `/repos/${repo}/check-runs`,
          {
            name: CHECK_NAME,
            head_sha: head,
            status: "completed",
            conclusion: "success",
            completed_at: expect.any(String),
            external_id: `cli-review:${cli}`,
            output: {
              title: "Merge confidence 5/5: 0 High, 0 Medium · CLI review",
              summary: expect.stringContaining(
                `[CLI review](https://reviews.example.com/cli/reviews/${cli})`,
              ),
            },
          },
        ],
      ]);
      // The reviews are those of the tree and base that this delivery compared.
      expect(linkCliReviews).not.toHaveBeenCalled();
      expect(cliReviewsOf).toHaveBeenNthCalledWith(
        1,
        repo,
        compared,
        undefined,
      );
      expect(cleanCliReviews).toHaveBeenCalledWith(covering, "hash");
      // The read and the write hold the PR's send lock and the head's lock, as
      // a queued run does.
      expect(inOrder).toHaveBeenCalledWith(repo, 7, expect.any(Function), head);
      // The reviews are read again under the lock, on its connection, as the
      // last read before the write.
      expect(cliReviewsOf).toHaveBeenNthCalledWith(2, repo, compared, {});

      const advisory = github([]);
      expect(await concludeFromCli(repo, 7, head, compared)).toBe(cli);
      expect(advisory[0][2]).toMatchObject({ conclusion: "neutral" });
    });

    it("leaves a head that has a run of the check to its review", async () => {
      for (const status of ["queued", "in_progress", "completed"]) {
        const writes = github([run(9, status)]);

        expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
        expect(writes).toEqual([]);
      }
    });

    it("answers a later event from the head's CLI check only while its review still qualifies", async () => {
      const writes = github([run(9, "completed"), cliRun]);

      expect(await concludeFromCli(repo, 7, head)).toBe(cli);
      // An event that did not link the PR's CLI reviews links them first.
      expect(linkCliReviews).toHaveBeenCalledWith(repo, 7);

      // The check names its own review. A newer clean review does not
      // replace it.
      clean("newer", cli);
      expect(await concludeFromCli(repo, 7, head, compared)).toBe(cli);

      // Since the check, another review of the tree and base reported a
      // finding or started, so no review of them can conclude a check.
      clean();
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      // The named review is not among the clean ones: the repository's
      // configuration changed since it ran, or the PR compares the head with
      // another base, such as after a retarget. A check run belongs to a
      // commit, so the PR does not inherit it.
      clean("another");
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      expect(writes).toEqual([]);
    });

    it("keeps the fix review of a PR whose last review reported findings", async () => {
      const reviewed = (...counts: number[]) =>
        vi
          .mocked(reviewedHeads)
          .mockResolvedValue(counts.map((findings) => ({ findings })) as never);
      const writes = github([]);

      reviewed(0, 2);
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      // The read uses the connection that holds the send lock.
      expect(reviewedHeads).toHaveBeenCalledWith(repo, 7, {});
      expect(writes).toEqual([]);

      // A check that another PR with this commit got does not stand in for
      // this PR's fix review.
      const shared = github([cliRun]);
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      expect(shared).toEqual([]);

      // After a clean review, the push is new work.
      reviewed(2, 0);
      github([]);
      expect(await concludeFromCli(repo, 7, head, compared)).toBe(cli);
    });

    it("keeps the PR review while a PR review of the PR runs or waits", async () => {
      const older = "9".repeat(40);
      const none = () => concludeFromCli(repo, 7, head, compared);
      const writes = github([]);

      // A running review has saved no result yet, and it can report findings.
      vi.mocked(reviewRunning).mockResolvedValueOnce(true);
      expect(await none()).toBeNull();
      expect(reviewRunning).toHaveBeenCalledWith(repo, 7, expect.anything());

      // A review of an older head that waits, or that runs before its
      // checkout gives it a record, has a queued run. Its run is in progress
      // after the checkout.
      vi.mocked(requestedHeads).mockResolvedValue([head, older]);
      for (const status of ["queued", "in_progress"]) {
        github([], undefined, { [older]: [run(8, status)] });
        expect(await none()).toBeNull();
      }
      // A failed read of that head's runs shows nothing, so the review starts.
      github([], undefined, { [older]: new Response("", { status: 502 }) });
      expect(await none()).toBeNull();
      // The same holds for a head that already has a CLI review's check.
      github([cliRun], undefined, { [older]: [run(8, "in_progress")] });
      expect(await none()).toBeNull();
      expect(writes).toEqual([]);

      // A review that ended saved its result, which the findings read sees.
      const ended = github([], undefined, { [older]: [run(8, "completed")] });
      expect(await none()).toBe(cli);
      expect(ended).toHaveLength(1);

      // The channel could not record the request of the head that this push
      // replaced. GitHub names that head, and its queued run shows the review.
      const replaced = () => concludeFromCli(repo, 7, head, compared, older);
      vi.mocked(requestedHeads).mockResolvedValue([]);
      const waits = github([], undefined, { [older]: [run(8, "queued")] });
      expect(await replaced()).toBeNull();
      expect(waits).toEqual([]);
      const over = github([], undefined, { [older]: [run(8, "completed")] });
      expect(await replaced()).toBe(cli);
      expect(over).toHaveLength(1);
    });

    it("starts the PR review when a CLI review of the tree and base starts while the delivery waits for the lock", async () => {
      const writes = github([]);
      // The first read finds the clean review. The read under the lock finds
      // a second review that runs, which leaves no clean review.
      vi.mocked(cleanCliReviews)
        .mockReturnValueOnce([cli])
        .mockReturnValueOnce([]);
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      expect(cliReviewsOf).toHaveBeenCalledTimes(2);
      expect(writes).toEqual([]);

      // The same holds for a head that already has the CLI review's check.
      const kept = github([cliRun]);
      vi.mocked(cleanCliReviews)
        .mockReturnValueOnce([cli])
        .mockReturnValueOnce([]);
      expect(await concludeFromCli(repo, 7, head, compared)).toBeNull();
      expect(kept).toEqual([]);
    });

    it("starts the PR review when no clean CLI review covers the head, or when a step fails", async () => {
      const writes = github([]);
      const none = () => concludeFromCli(repo, 7, head, compared);

      vi.mocked(cleanCliReviews).mockReturnValueOnce([]);
      expect(await none()).toBeNull();

      // The delivery's link failed or found nothing.
      expect(await concludeFromCli(repo, 7, head, null)).toBeNull();
      // The link compared a newer head than this delivery's.
      expect(
        await concludeFromCli(repo, 7, head, {
          ...compared,
          headSha: "e".repeat(40),
        }),
      ).toBeNull();
      vi.mocked(linkCliReviews).mockRejectedValueOnce(new Error("no GitHub"));
      expect(await concludeFromCli(repo, 7, head)).toBeNull();
      expect(cliReviewsOf).toHaveBeenCalledTimes(1);

      vi.mocked(cliReviewsOf).mockRejectedValueOnce(new Error("down"));
      expect(await none()).toBeNull();
      vi.mocked(reviewedHeads).mockRejectedValueOnce(new Error("down"));
      expect(await none()).toBeNull();
      vi.mocked(currentConfiguration).mockRejectedValueOnce(
        new Error("not enrolled"),
      );
      expect(await none()).toBeNull();

      // Without the send lock, a queued run can post at the same moment.
      vi.mocked(inOrder).mockImplementationOnce(async (_repo, _pr, send) =>
        send({} as never, false),
      );
      expect(await none()).toBeNull();
      expect(writes).toEqual([]);

      // The head's runs cannot be read, so a review's run can exist.
      const unread = github(new Response("", { status: 502 }));
      expect(await none()).toBeNull();
      expect(unread).toEqual([]);

      // A full page of other apps' runs can leave out a run of this check.
      const full = github(
        Array.from({ length: 100 }, (_, i) => run(i + 1, "completed", "other")),
      );
      expect(await none()).toBeNull();
      expect(full).toEqual([]);

      github([], 502);
      expect(await none()).toBeNull();
    });

    it("keeps the CLI review's check when the head gets a Not reviewed reason", async () => {
      const kept = github([cliRun]);
      expect(await postNotReviewed(repo, head, unreviewed("paused"))).toBe(
        false,
      );
      expect(kept).toEqual([]);
      // A check without a review still takes the place of that run.
      expect(await postNeutralCheck(repo, head, unreviewed("paused"))).toBe(
        true,
      );
      expect(kept).toHaveLength(1);

      const posted = github([]);
      expect(await postNotReviewed(repo, head, unreviewed("paused"))).toBe(
        true,
      );
      expect(posted).toMatchObject([
        ["POST", `/repos/${repo}/check-runs`, { conclusion: "neutral" }],
      ]);

      // A failed read posts the reason, so a required check never waits.
      const unread = github(new Response("", { status: 502 }));
      expect(await postNotReviewed(repo, head, unreviewed("paused"))).toBe(
        true,
      );
      expect(unread).toHaveLength(1);
    });

    it("does not count a kept CLI check as an updated check when reviews are paused", async () => {
      for (let i = 0; i < 2; i++) {
        vi.mocked(readGate).mockResolvedValueOnce({
          ...DEFAULT_GATE,
          skip: "paused",
        });
      }
      vi.mocked(latestReviewsOf).mockResolvedValueOnce([]);
      const writes = github([cliRun]);

      expect(await updateOpenChecks(repo)).toEqual({ updated: [], failed: 0 });
      expect(writes).toEqual([]);
    });

    it("takes the head from the admin's action, as a waiting review does", async () => {
      github([cliRun]);
      expect(await headTaken(repo, head)).toBe(true);

      github([{ ...run(9, "queued"), started_at: new Date().toISOString() }]);
      expect(await headTaken(repo, head)).toBe(true);

      // A review's completed run is the review records' to count.
      github([cliRun, run(13, "completed")]);
      expect(await headTaken(repo, head)).toBe(false);
    });
  });

  it("names the running review that a queued review waits for", () => {
    expect(waiting("c".repeat(40))).toEqual({
      title: "Queued: waiting for the review of ccccccc",
      summary: expect.stringContaining(
        "A review of this PR is running on `ccccccc`.",
      ),
    });
  });

  it("passes the head's queued run when the head gets no review", async () => {
    const writes = github([run(9, "queued")]);

    await postNeutralCheck(repo, head, unreviewed("paused"));
    expect(writes).toEqual([
      [
        "PATCH",
        `/repos/${repo}/check-runs/9`,
        expect.objectContaining({
          status: "completed",
          conclusion: "neutral",
          output: unreviewed("paused"),
        }),
      ],
    ]);
  });

  it("retains the most recent completed block from the same app on the same head during a history outage", async () => {
    const writes = github([
      { ...run(8, "completed"), conclusion: "failure" },
      run(12, "queued"),
      { ...run(10, "completed", "another-app"), conclusion: "success" },
    ]);
    await finishIncompleteReview(repo, head, {
      conclusion: "neutral",
      title: "Incomplete",
      summary: "History unavailable.",
    });
    expect(writes).toEqual([
      [
        "PATCH",
        `/repos/${repo}/check-runs/12`,
        expect.objectContaining({ conclusion: "failure" }),
      ],
    ]);
  });
  it("completes the known run or publishes a completed replacement when the check list is unreadable", async () => {
    const output = {
      conclusion: "neutral" as const,
      title: "Incomplete",
      summary: "History unavailable.",
    };
    const writes = github(new Response("", { status: 503 }));
    await finishIncompleteReview(repo, head, output, 12);
    await finishIncompleteReview(repo, head, output);
    expect(
      writes.map(([verb, path, body]) => [
        verb,
        path,
        (body as { status: string }).status,
      ]),
    ).toEqual([
      ["PATCH", `/repos/${repo}/check-runs/12`, "completed"],
      ["POST", `/repos/${repo}/check-runs`, "completed"],
    ]);
  });
});

describe("resolveThreads", () => {
  it("reads the threads once and resolves only the agent's unresolved threads", async () => {
    const thread = (
      root: number,
      login: string,
      type: string,
      isResolved = false,
    ) => ({
      id: `T${root}`,
      isResolved,
      first: {
        nodes: [
          {
            databaseId: root,
            author: { login, __typename: type },
            body: "A finding.",
            createdAt: "2026-11-05T00:00:00Z",
          },
        ],
      },
      newest: { nodes: [] },
    });
    let reads = 0;
    const resolved: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("resolveReviewThread")) {
        resolved.push(variables.id);
        return Response.json({
          data: { resolveReviewThread: { thread: { isResolved: true } } },
        });
      }
      reads++;
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  thread(1, "review-agent", "Bot"),
                  thread(2, "review-agent", "Bot", true),
                  thread(3, "other-reviewer", "Bot"),
                  thread(4, "robin", "User"),
                ],
              },
            },
          },
        },
      });
    });

    expect(await resolveThreads("acme/shop", 7, [1, 2, 3, 4, 1, 99])).toEqual([
      1,
    ]);
    expect(resolved).toEqual(["T1"]);
    expect(reads).toBe(1);
  });
});
