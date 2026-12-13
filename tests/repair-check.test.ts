import { beforeEach, expect, it, vi } from "vitest";
import { formatReport } from "../agent/lib/report";
import type { ReviewResult } from "../agent/lib/review";
import submitReview, { reviewSubmission } from "../agent/tools/submit_review";

vi.mock("../agent/lib/linear-issues", () => ({
  linearTurn: () => ({ keys: [] }),
}));

const routing = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../agent/lib/route", () => ({ route: routing }));

// The review records and the sandbox test, which only a GitHub turn reads.
const records = vi.hoisted(() => ({
  fixReview: vi.fn(),
  closingChecksOf: vi.fn(),
}));
vi.mock("../agent/lib/db/reviews", () => records);
const twoHead = vi.hoisted(() => ({ runAtBothHeads: vi.fn() }));
vi.mock("../agent/lib/two-head", async (original) => ({
  ...(await original<typeof import("../agent/lib/two-head")>()),
  ...twoHead,
}));
vi.mock("../agent/sandbox", () => ({ environment: {} }));
vi.mock("../agent/lib/settings", () => ({
  reviewProfile: async () => ({ testCommand: "bash <file>" }),
}));

const head = "a".repeat(40);
const lastHead = "d".repeat(40);
beforeEach(() => {
  routing.get.mockReturnValue({ turnId: "turn", headSha: head });
  records.fixReview.mockReset().mockResolvedValue(null);
  records.closingChecksOf.mockReset().mockResolvedValue(null);
  twoHead.runAtBothHeads.mockReset();
});
const finding = {
  severity: "high" as const,
  location: "workflow.ts:1",
  defect: "The pending write loses its owner.",
  trigger: "The write succeeds but its response is lost.",
  failure: "The next request cannot retry.",
  proof: "read" as "read" | "reproduced",
  evidence: "The focused check reproduces it.",
  fix: "Reconcile the saved result in the existing write owner.",
  closingChecks: [
    "`workflow.ts:1`: a retry after a lost response succeeds.",
    "A fresh key with identical fields creates a new item.",
  ],
};
const check = {
  owner: "workflow.ts:createWork",
  rule: "Resolve the accepted request by its stored request key.",
  search: "rg -n createWork src",
  places: [{ location: "workflow.ts:1", result: "fails" as const }],
  validCase: "A fresh key with identical fields creates a new item.",
  verification: "Read workflow.ts:1-30. The retry command passed.",
  occurs: "success path" as const,
  harm: "recoverable" as const,
  onBase: false,
};
const report = (count: number): ReviewResult => ({
  headSha: head,
  score: count ? 2 : 5,
  scoreReasons: count ? ["A required operation fails."] : [],
  findings: Array.from({ length: count }, () => ({ ...finding })),
  commands: [],
  doneWhen: [],
  overview: {
    purpose: "Transfers work between steps.",
    changes: [
      { behavior: "Saves submitted work.", verified: "Read workflow.ts:1-30." },
    ],
  },
  summary: "Checked the changed paths.",
  checksNotRun: [],
  unavailableContext: [],
});
const input = (count: number) => ({
  ...report(count),
  workflowCheck: "Followed submission through the saved result and retry.",
  repairChecks: Array.from({ length: count }, () => ({ ...check })),
});
const context = (headSha = head) =>
  ({
    session: { turn: { id: "turn" }, auth: { current: null } },
    messages: [
      {
        role: "user",
        content: `Review pull request #7 in acme/shop at its head commit.\nRepository: acme/shop\nBase SHA: ${"c".repeat(40)}\nHead SHA: ${headSha}`,
      },
    ],
  }) as unknown as Parameters<typeof submitReview.execute>[1];

it("requires exactly one complete evidence check per finding", () => {
  const schema = reviewSubmission;
  expect(schema.safeParse(input(2)).success).toBe(true);
  expect(schema.safeParse({ ...input(2), repairChecks: [check] }).success).toBe(
    false,
  );
  expect(
    schema.safeParse({ ...input(1), repairChecks: [check, check] }).success,
  ).toBe(false);
  expect(
    schema.safeParse({ ...input(1), repairChecks: [{ ...check, rule: " " }] })
      .success,
  ).toBe(false);
  const { repairChecks: _omitted, ...withoutChecks } = input(1);
  expect(schema.safeParse(withoutChecks).success).toBe(false);
});

const promised = [
  {
    item: "A lost response retries.",
    status: "not met" as const,
    note: "Fails at `workflow.ts:1`.",
  },
];
const repeated = (() => {
  const { closingChecks: _first, ...rest } = finding;
  return {
    ...rest,
    earlierFindingId: "2f0b6f0e-4c1d-4e7a-9f55-0d7e2a6b9c11",
    failingChecks: [1],
  };
})();
const problems = (value: unknown) =>
  JSON.stringify(reviewSubmission.safeParse(value).error?.issues ?? []);

it("refuses a High whose trigger is on the failure path and whose harm is recoverable", () => {
  const rare = {
    ...check,
    occurs: "failure path" as const,
    harm: "recoverable" as const,
  };
  expect(problems({ ...input(1), repairChecks: [rare] })).toContain(
    "Submit it as Medium",
  );
  expect(
    problems({ ...input(1), findings: [repeated], repairChecks: [rare] }),
  ).toContain("Submit it as Medium");
  for (const admitted of [
    { ...input(1), repairChecks: [{ ...rare, harm: "lasting" }] },
    { ...input(1), repairChecks: [{ ...rare, occurs: "success path" }] },
    { ...input(1), doneWhen: promised, repairChecks: [rare] },
    {
      ...input(1),
      score: 4,
      findings: [{ ...finding, severity: "medium" }],
      repairChecks: [rare],
    },
  ]) {
    expect(problems(admitted)).toBe("[]");
  }
});

it("refuses a new finding whose failure the base already has", () => {
  const old = { ...check, onBase: true };
  expect(problems({ ...input(1), repairChecks: [old] })).toContain(
    "Not blocking: already on the base",
  );
  for (const admitted of [
    { ...input(1), doneWhen: promised, repairChecks: [old] },
    { ...input(1), findings: [repeated], repairChecks: [old] },
  ]) {
    expect(problems(admitted)).toBe("[]");
  }
});

it("requires each repair check to say when the trigger occurs and what it harms", () => {
  const { occurs: _occurs, ...withoutOccurs } = check;
  const { harm: _harm, ...withoutHarm } = check;
  const { onBase: _onBase, ...withoutBase } = check;
  for (const incomplete of [withoutOccurs, withoutHarm, withoutBase]) {
    expect(
      reviewSubmission.safeParse({ ...input(1), repairChecks: [incomplete] })
        .success,
    ).toBe(false);
  }
});

// The schema that the model gets keeps the refusals of `proof`.
it("refuses a proof that the reproduction does not match", () => {
  const reproduction = { command: "node --test a", exitCode: 1, output: "o" };
  for (const [extra, message] of [
    [{ proof: "reproduced" }, "Finding 1 (`workflow.ts:1`)"],
    [{ proof: "read", reproduction }, "Finding 1 (`workflow.ts:1`)"],
  ] as const) {
    const submission = input(1);
    Object.assign(submission.findings[0], extra);
    expect(problems(submission)).toContain(message);
  }
});

it("submits clean reports with no repair checks and no preliminary tool call", async () => {
  const parsed = reviewSubmission.parse(input(0));
  expect(await submitReview.execute(parsed, context())).toEqual({
    result: report(0),
    report: formatReport(report(0)),
  });
  expect(
    reviewSubmission.safeParse({ ...input(0), workflowCheck: "" }).success,
  ).toBe(false);
});

it("keeps internal checks out of the recorded result and public report", async () => {
  const parsed = reviewSubmission.parse(input(1));
  const output = await submitReview.execute(parsed, context());
  expect(output).toEqual({
    result: report(1),
    report: formatReport(report(1)),
  });
});

it("preserves score and Done-when validation from the public report schema", () => {
  const schema = reviewSubmission;
  expect(
    schema.safeParse({ ...input(1), score: 5, scoreReasons: [] }).success,
  ).toBe(false);
  expect(schema.safeParse({ ...input(1), score: 4 }).success).toBe(false);
  expect(schema.safeParse({ ...input(1), scoreReasons: [] }).success).toBe(
    false,
  );
  expect(
    schema.safeParse({
      ...input(0),
      doneWhen: [{ item: "Save the work.", status: "not met", note: "Fails." }],
    }).success,
  ).toBe(false);
});

it("refuses a stale head, a target from another turn, or a missing target", async () => {
  const parsed = reviewSubmission.parse(input(1));
  routing.get.mockReturnValue({ turnId: "turn", headSha: "b".repeat(40) });
  await expect(
    Promise.resolve().then(() =>
      submitReview.execute(parsed, context("b".repeat(40))),
    ),
  ).rejects.toThrow("verified review target");
  routing.get.mockReturnValue({ turnId: "earlier-turn", headSha: head });
  await expect(submitReview.execute(parsed, context())).rejects.toThrow(
    "verified review target",
  );
  routing.get.mockReturnValue(null);
  const noTarget = context();
  await expect(
    Promise.resolve().then(() => submitReview.execute(parsed, noTarget)),
  ).rejects.toThrow("verified review target");
});

it("publishes the retained GitHub and API target after compaction removes its context", async () => {
  const parsed = reviewSubmission.parse(input(0));
  for (const attributes of [{}, { repository: "acme/shop" }]) {
    const ctx = {
      ...context(),
      session: { turn: { id: "turn" }, auth: { current: { attributes } } },
      messages: [
        { role: "system", content: "The prior conversation was summarized." },
        { role: "user", content: "Please finish the review." },
      ],
    } as unknown as Parameters<typeof submitReview.execute>[1];
    expect(await submitReview.execute(parsed, ctx)).toEqual({
      result: report(0),
      report: formatReport(report(0)),
    });
  }
});

it("accepts the refreshed route when a new delivery joins the review", async () => {
  const next = "b".repeat(40);
  routing.get.mockReturnValue({ turnId: "turn", headSha: next });
  const parsed = reviewSubmission.parse({ ...input(0), headSha: next });
  expect(await submitReview.execute(parsed, context())).toMatchObject({
    result: { headSha: next },
  });
});

it("leaves authenticated snapshot head validation with the existing CLI hook", async () => {
  routing.get.mockReturnValue(null);
  const parsed = reviewSubmission.parse(input(0));
  const ctx = {
    ...context(),
    messages: [],
    session: {
      turn: { id: "turn" },
      auth: {
        current: {
          authenticator: "air-cli",
          attributes: { cliReviewId: "owned-snapshot" },
        },
      },
    },
  } as unknown as Parameters<typeof submitReview.execute>[1];
  expect(await submitReview.execute(parsed, ctx)).toEqual({
    result: report(0),
    report: formatReport(report(0)),
  });
  const other = {
    ...ctx,
    session: {
      ...ctx.session,
      auth: {
        current: { ...ctx.session.auth.current, authenticator: "other" },
      },
    },
  } as unknown as Parameters<typeof submitReview.execute>[1];
  await expect(submitReview.execute(parsed, other)).rejects.toThrow(
    "verified review target",
  );
});

// One finding covers its defect, and the records decide what a review after a
// review with findings may submit.
const github = () =>
  ({
    ...context(),
    session: {
      id: "session",
      turn: { id: "turn" },
      auth: {
        current: { attributes: { repository: "acme/shop" } },
      },
    },
    getSandbox: async () => ({}),
  }) as unknown as Parameters<typeof submitReview.execute>[1];
// The tool's output, which Eve types as a value or a stream.
const submit = async (
  ...args: Parameters<typeof submitReview.execute>
): Promise<{ result: ReviewResult; report: string }> =>
  (await submitReview.execute(...args)) as {
    result: ReviewResult;
    report: string;
  };
const reproduction = {
  command: "pnpm vitest run tmp/retry.test.ts",
  test: { path: "tmp/retry.test.ts", content: "test" },
  exitCode: 1,
  output: "1 failed",
};
const proven = { proof: "reproduced" as const, reproduction };
const earlierId = "11111111-1111-4111-8111-111111111111";
const repeat = (failingChecks?: number[]) => {
  const { closingChecks: _first, ...rest } = finding;
  return {
    ...input(1),
    findings: [{ ...rest, earlierFindingId: earlierId, failingChecks }],
    repairChecks: [{ ...check, search: undefined, places: [] }],
  };
};

it("requires a new finding's closing checks, search, and every failing place in its trigger", () => {
  const schema = reviewSubmission;
  const { closingChecks: _none, ...bare } = finding;
  const onlyFailure = { ...finding, closingChecks: [finding.closingChecks[0]] };
  expect(
    schema.safeParse({ ...input(1), findings: [onlyFailure] }).success,
  ).toBe(false);
  expect(
    schema.safeParse({
      ...input(1),
      findings: [onlyFailure],
      repairChecks: [{ ...check, validCase: onlyFailure.closingChecks[0] }],
    }).success,
  ).toBe(false);
  expect(schema.safeParse({ ...input(1), findings: [bare] }).success).toBe(
    false,
  );
  for (const repairCheck of [
    { ...check, search: undefined },
    { ...check, places: [] },
    { ...check, places: [{ location: "workflow.ts:1", result: "passes" }] },
  ]) {
    expect(
      schema.safeParse({ ...input(1), repairChecks: [repairCheck] }).success,
    ).toBe(false);
  }
  const sibling = { location: "retry.ts:9", result: "fails" as const };
  const two = { ...check, places: [...check.places, sibling] };
  const omitted = schema.safeParse({ ...input(1), repairChecks: [two] });
  expect(omitted.success).toBe(false);
  expect(JSON.stringify(omitted.error?.issues)).toContain("retry.ts:9");
  const named = {
    ...finding,
    trigger: `${finding.trigger} Also at retry.ts:9.`,
  };
  // A place without a closing check would stay broken when the finding closes.
  const unchecked = schema.safeParse({
    ...input(1),
    findings: [named],
    repairChecks: [two],
  });
  expect(unchecked.success).toBe(false);
  expect(JSON.stringify(unchecked.error?.issues)).toContain(
    "no closing check that names `retry.ts:9`",
  );
  // The list has no cap, so a finding can give a check for each place.
  const many = Array.from({ length: 12 }, (_, i) => `more.ts:${i + 1}`);
  expect(
    schema.safeParse({
      ...input(1),
      findings: [
        {
          ...named,
          trigger: `${named.trigger} Also at ${many.join(", ")}.`,
          closingChecks: [
            ...finding.closingChecks,
            "`retry.ts:9`: the retry returns the saved result.",
            ...many.map((place) => `\`${place}\`: the saved result returns.`),
          ],
        },
      ],
      repairChecks: [
        {
          ...two,
          places: [
            ...two.places,
            ...many.map((location) => ({ location, result: "fails" })),
          ],
        },
      ],
    }).success,
  ).toBe(true);
  // A place that passes, or that the review did not check, needs no example.
  expect(
    schema.safeParse({
      ...input(1),
      repairChecks: [
        {
          ...check,
          places: [
            ...check.places,
            { location: "retry.ts:9", result: "passes" },
            { location: "queue.ts:4", result: "not checked" },
          ],
        },
      ],
    }).success,
  ).toBe(true);
});

it("counts a place as named only by its complete file:line", () => {
  const place = { location: "workflow.ts:12", result: "fails" as const };
  const accepted = (trigger: string, closing: string) =>
    reviewSubmission.safeParse({
      ...input(1),
      findings: [
        {
          ...finding,
          trigger,
          closingChecks: [...finding.closingChecks, closing],
        },
      ],
      repairChecks: [{ ...check, places: [...check.places, place] }],
    }).success;
  const exact = "`workflow.ts:12`: the retry succeeds.";
  expect(accepted("Also at workflow.ts:12.", exact)).toBe(true);
  for (const other of [
    "workflow.ts:123",
    "old-workflow.ts:12",
    "lib/workflow.ts:12",
    "test#workflow.ts:12",
    "old!workflow.ts:12",
    "old=workflow.ts:12",
    "old%workflow.ts:12",
  ]) {
    expect(accepted(`Also at ${other}.`, exact)).toBe(false);
    expect(accepted("Also at workflow.ts:12.", `\`${other}\`: ok.`)).toBe(
      false,
    );
  }
});

it("lets a repeat name failing checks but never give its own closing checks", () => {
  const schema = reviewSubmission;
  expect(schema.safeParse(repeat([1])).success).toBe(true);
  expect(schema.safeParse(repeat()).success).toBe(true);
  const own = repeat([1]);
  expect(
    schema.safeParse({
      ...own,
      findings: [{ ...own.findings[0], closingChecks: ["A wider check."] }],
    }).success,
  ).toBe(false);
});

it("refuses a repeat that names no stored closing check", async () => {
  records.closingChecksOf.mockResolvedValue(["First.", "Second."]);
  for (const numbers of [undefined, [3], [1, 3]]) {
    await expect(
      submitReview.execute(reviewSubmission.parse(repeat(numbers)), github()),
    ).rejects.toThrow("from 1 to 2");
  }
  expect(records.closingChecksOf).toHaveBeenCalledWith(earlierId);
  const output = await submit(reviewSubmission.parse(repeat([2])), github());
  expect(output.result.findings[0].failingChecks).toEqual([2]);
  // A finding saved before closing checks keeps the trigger rule.
  records.closingChecksOf.mockResolvedValue(null);
  await expect(
    submitReview.execute(reviewSubmission.parse(repeat()), github()),
  ).resolves.toBeDefined();
});

it("admits a new finding in a fix review only when its test passes at the last reviewed head and fails at this head", async () => {
  records.fixReview.mockResolvedValue(lastHead);
  const tested = (extra = {}) =>
    reviewSubmission.parse({
      ...input(1),
      findings: [{ ...finding, ...proven, ...extra }],
    });

  await expect(
    submitReview.execute(reviewSubmission.parse(input(1)), github()),
  ).rejects.toThrow("has no reproduction");
  expect(twoHead.runAtBothHeads).not.toHaveBeenCalled();

  for (const [test, message] of [
    [{ ran: true, exitAtLastHead: 1, exitAtHead: 1 }, "also fails it"],
    [{ ran: true, exitAtLastHead: 0, exitAtHead: 0 }, "does not show"],
    [{ ran: false, reason: "The last reviewed head is gone." }, "is gone"],
  ] as const) {
    twoHead.runAtBothHeads.mockResolvedValue(test);
    await expect(submitReview.execute(tested(), github())).rejects.toThrow(
      message,
    );
  }
  twoHead.runAtBothHeads.mockRejectedValue(new Error("sandbox"));
  await expect(submitReview.execute(tested(), github())).rejects.toThrow(
    "could not confirm",
  );

  // A sandbox that cannot open refuses the finding too.
  const closed = {
    ...github(),
    getSandbox: async () => {
      throw new Error("stopped");
    },
  } as unknown as Parameters<typeof submitReview.execute>[1];
  await expect(submitReview.execute(tested(), closed)).rejects.toThrow(
    "could not confirm",
  );

  twoHead.runAtBothHeads.mockResolvedValue({
    ran: true,
    exitAtLastHead: 0,
    exitAtHead: 1,
  });
  // The tool's own result replaces a value that the model gives.
  const forged = { lastHead: head, exitAtLastHead: 0, exitAtHead: 9 };
  const output = await submit(
    tested({ reproduction: { ...reproduction, twoHead: forged } }),
    github(),
  );
  expect(twoHead.runAtBothHeads).toHaveBeenLastCalledWith(
    {},
    expect.objectContaining({ lastHead, headSha: head }),
  );
  expect(output.result.findings[0].reproduction?.twoHead).toEqual({
    lastHead,
    exitAtLastHead: 0,
    exitAtHead: 1,
  });
  expect(output.report).toContain("Broken by this push");
});

it("tests each new finding of a fix review, however many, and no repeat", async () => {
  records.fixReview.mockResolvedValue(lastHead);
  // Four regressions that one push caused, each with its test.
  twoHead.runAtBothHeads.mockResolvedValue({
    ran: true,
    exitAtLastHead: 0,
    exitAtHead: 1,
  });
  const four = reviewSubmission.parse({
    ...input(4),
    findings: Array.from({ length: 4 }, () => ({ ...finding, ...proven })),
  });
  const output = await submit(four, github());
  expect(twoHead.runAtBothHeads).toHaveBeenCalledTimes(4);
  expect(output.result.findings.every((f) => f.reproduction?.twoHead)).toBe(
    true,
  );

  twoHead.runAtBothHeads.mockClear();
  await expect(
    submitReview.execute(reviewSubmission.parse(repeat([1])), github()),
  ).resolves.toBeDefined();
  expect(twoHead.runAtBothHeads).not.toHaveBeenCalled();
});

it("tests no finding outside a fix review, and refuses nothing when the records cannot be read", async () => {
  const parsed = reviewSubmission.parse(input(1));
  // A first review, and a review after a clean review.
  await expect(submitReview.execute(parsed, github())).resolves.toBeDefined();
  // An API turn, such as an eval, has no records.
  records.fixReview.mockResolvedValue(lastHead);
  await expect(submitReview.execute(parsed, context())).resolves.toBeDefined();
  expect(records.fixReview).toHaveBeenCalledTimes(1);
  records.fixReview.mockRejectedValue(new Error("neon"));
  await expect(submitReview.execute(parsed, github())).resolves.toBeDefined();
  expect(twoHead.runAtBothHeads).not.toHaveBeenCalled();
  // The model cannot claim a test that the tool did not run.
  const forged = reviewSubmission.parse({
    ...input(1),
    findings: [
      {
        ...finding,
        proof: "reproduced",
        reproduction: {
          ...reproduction,
          twoHead: { lastHead, exitAtLastHead: 0, exitAtHead: 1 },
        },
      },
    ],
  });
  const output = await submit(forged, context());
  expect(output.result.findings[0].reproduction?.twoHead).toBeUndefined();
});
