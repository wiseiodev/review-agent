import { defineTool } from "eve/tools";
import { z } from "zod";
import { cliReviewId } from "../lib/cli-reviews";
import { closingChecksOf, fixReview } from "../lib/db/reviews";
import { linearTurn, noteLinear } from "../lib/linear-issues";
import { errorFields, logLine } from "../lib/log";
import { formatReport } from "../lib/report";
import { type ReviewResult, reviewResult } from "../lib/review";
import { route } from "../lib/route";
import { reviewProfile } from "../lib/settings";
import { brokenByPush, runAtBothHeads, type TwoHead } from "../lib/two-head";
import { environment } from "../sandbox";

const repairCheck = z.object({
  owner: z
    .string()
    .trim()
    .min(1)
    .describe("The existing file/function to change."),
  rule: z
    .string()
    .trim()
    .min(1)
    .describe(
      "The concrete repair rule. Identify the stored identity, accepted input, or committed state that proves the consumer's required meaning. Verify the owner provides it, or name the missing decision.",
    ),
  search: z
    .string()
    .trim()
    .optional()
    .describe(
      "For a new finding: the search that found each place where the broken rule applies, such as the `rg` commands or `related` calls that you ran. Leave it out for a repeat.",
    ),
  places: z
    .array(
      z.object({
        location: z.string().trim().min(1).describe("file:line"),
        result: z.enum(["fails", "passes", "not checked"]),
      }),
    )
    .default([])
    .describe(
      "For a new finding: each place that the search found where the broken rule applies, such as each caller, reader, renderer, entry point, and input form, with what your check of it showed. Include the finding's own place. Name each place that you did not check. The finding's trigger must give every place that fails, because a later review does not look for more cases. Use [] for a repeat.",
    ),
  validCase: z
    .string()
    .trim()
    .min(1)
    .describe(
      "For a new finding copy a separate public closing check verbatim: the closest permitted case the repair could reject, overwrite, or hide, and its required outcome.",
    ),
  verification: z
    .string()
    .trim()
    .min(1)
    .describe(
      "The source sections or focused command actually checked. Distinguish unexecuted completion checks.",
    ),
  occurs: z
    .enum(["success path", "failure path"])
    .describe(
      "When the trigger occurs. `success path`: each call succeeds, such as ordinary traffic, a normal user or admin action, a scheduled job, a deploy, or an input that a person can write on purpose. `failure path`: the trigger needs a call that fails, times out, or loses its response, a retry, or two requests that overlap.",
    ),
  harm: z
    .enum(["lasting", "recoverable"])
    .describe(
      "`lasting`: stored data is lost or wrong, money is charged or paid wrongly, or a security boundary opens. `recoverable`: a retry, a reload, or the next run repairs the effect.",
    ),
  onBase: z
    .boolean()
    .describe(
      "For a new finding: true when the same trigger gives the same failure at the base commit, so this change did not cause it. False when the change causes the failure, or makes its trigger reachable or more frequent. False for a repeat.",
    ),
});

type Submission = ReviewResult & {
  repairChecks: z.infer<typeof repairCheck>[];
};

const names = (text: string, location: string) =>
  new RegExp(
    `(?<![^\\s\`'"(\\[{<,;:*])${location.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\p{N})`,
    "u",
  ).test(text);

// What a submission's own fields must show, for every channel. A new finding
// gives its closing checks and each place that its search found, and its
// trigger names every failing place, so one finding covers the defect. A repeat
// gives no closing checks: the first report's list is the only one.
//
// Two rules keep a finding that is not worth a stop out of the gate. A High
// finding's trigger is on the success path, or its harm is lasting: a
// failure-path trigger with recoverable harm is Medium. And the base does not
// have a new finding's failure, because then this change did not cause it. A
// finding that a `not met` Done-when item cites passes both, because the change
// promised that behavior.
function fieldProblems(input: Submission): string[] {
  return input.findings.flatMap((f, i) => {
    const name = `Finding ${i + 1} (\`${f.location}\`)`;
    const check = input.repairChecks[i];
    const promised = input.doneWhen.some(
      (d) => d.status === "not met" && d.note.includes(`\`${f.location}\``),
    );
    const rare =
      check &&
      !promised &&
      f.severity === "high" &&
      check.occurs === "failure path" &&
      check.harm === "recoverable"
        ? [
            `${name} is High, but its repair check says that its trigger is on the failure path and that its harm is recoverable. Submit it as Medium.`,
          ]
        : [];
    if (f.earlierFindingId) {
      return [
        ...rare,
        ...(f.closingChecks
          ? [
              `${name} is a repeat, so it gives no closingChecks. Its first report's checks stay as they are. Name the ones that still fail in failingChecks.`,
            ]
          : []),
      ];
    }
    if (!check) return [];
    if (check.onBase && !promised) {
      return [
        `${name}: its repair check says that the base gives the same failure for the same trigger, so this change did not cause it. Leave it out of the findings. Put it in the summary as a note that starts with \`Not blocking: already on the base\`, with its file:line.`,
      ];
    }
    const failing = check.places.filter((p) => p.result === "fails");
    const unnamed = failing.filter(
      (p) => p.location !== f.location && !names(f.trigger, p.location),
    );
    // A place without a check would stay broken when the finding is fixed.
    const unchecked = failing.filter(
      (p) =>
        !f.closingChecks?.some(
          (item) => item !== check.validCase && names(item, p.location),
        ),
    );
    return [
      ...rare,
      ...(f.closingChecks?.includes(check.validCase)
        ? []
        : [
            `${name} needs a separate public closing check for the closest permitted case. Copy that check verbatim into validCase.`,
          ]),
      ...(f.closingChecks
        ? []
        : [`${name} is a new finding, so it needs closingChecks.`]),
      ...(f.failingChecks
        ? [`${name} is a new finding, so it gives no failingChecks.`]
        : []),
      ...(check.search && failing.length > 0
        ? []
        : [
            `${name} needs its repair check's search and places: the search that found each place where the broken rule applies, and each place with its result, including the place that fails.`,
          ]),
      ...unnamed.map(
        (p) =>
          `${name} leaves \`${p.location}\` out of its trigger. Its repair check says that this place fails, so give it in the trigger with its example.`,
      ),
      ...(f.closingChecks ? unchecked : []).map(
        (p) =>
          `${name} has no closing check that names \`${p.location}\`. Its repair check says that this place fails, so give a closing check for it.`,
      ),
    ];
  });
}

export const reviewSubmission = reviewResult
  .safeExtend({
    workflowCheck: z
      .string()
      .trim()
      .min(1)
      .describe(
        "Brief evidence for the promised workflow from first input to final visible outcome, even with no findings. Check changed handoffs and distinguish running work from terminal unavailable evidence. An accepted write does not prove its final effect. State any uncertainty.",
      ),
    repairChecks: z
      .array(repairCheck)
      .describe(
        "One internal evidence check per finding, in finding order. Put the supported rule, completion checks, and valid behavior in the finding's fix direction too. Use [] when there are no findings. These checks are not published.",
      ),
  })
  .refine((input) => input.repairChecks.length === input.findings.length, {
    message: "Give one repair check per finding, in finding order.",
    path: ["repairChecks"],
  })
  .superRefine((input, ctx) => {
    for (const message of fieldProblems(input)) {
      ctx.addIssue({ code: "custom", message, path: ["findings"] });
    }
  });

type Refusal = {
  reason:
    | "no_test"
    | "not_broken"
    | "untested"
    | "unknown_check"
    | "repair_contract"
    | "severity"
    | "outside_delta"
    | "unknown_finding";
  message: string;
  test?: TwoHead;
  index?: number;
};

// Why a fix review's new finding is refused after its test ran at both heads.
function testRefusal(name: string, lastHead: string, test: TwoHead): Refusal {
  const last = `\`${lastHead.slice(0, 7)}\``;
  if (!test.ran) {
    return {
      reason: "untested",
      test,
      message: `${name}: ${test.reason} So the tool could not confirm that this push broke it.`,
    };
  }
  return {
    reason: "not_broken",
    test,
    message:
      test.exitAtLastHead === 0
        ? `${name}: its test passed at the last reviewed head ${last} and at this head, so it does not show the failure.`
        : `${name}: its test exited ${test.exitAtLastHead} at the last reviewed head ${last} and ${test.exitAtHead} at this head. The last reviewed head also fails it, so this push did not break it.`,
  };
}

/**
 * What the review records allow a GitHub review to submit:
 *
 * - A repeat of a finding with closing checks names the checks that still
 *   fail, by their numbers. So a repeat cannot move the finding's goal.
 * - In a fix review, a new finding needs a test that passes at the last
 *   reviewed head and fails at this head. The tool runs it, so a test that
 *   the last reviewed head also fails makes a note, whatever the finding says.
 *
 * An admitted finding keeps both exit codes. A failed read of the records
 * refuses nothing, and a test that cannot run refuses its finding.
 */
async function refusals(
  result: ReviewResult,
  ctx: Parameters<Parameters<typeof defineTool>[0]["execute"]>[1],
): Promise<Refusal[]> {
  const key = { sessionId: ctx.session.id, turnId: ctx.session.turn.id };
  const repo = ctx.session.auth.current?.attributes.repository;
  let lastHead: string | null;
  let stored: (string[] | null)[];
  try {
    lastHead = await fixReview(key);
    stored = await Promise.all(
      result.findings.map((f) =>
        f.earlierFindingId ? closingChecksOf(f.earlierFindingId) : null,
      ),
    );
  } catch (error) {
    logLine("warn", "review.gate_unread", { ...key, ...errorFields(error) });
    return [];
  }
  const refused: Refusal[] = [];
  const name = (i: number) =>
    `Finding ${i + 1} (\`${result.findings[i].location}\`)`;
  result.findings.forEach((f, i) => {
    const checks = stored[i];
    if (!checks) return;
    const named = f.failingChecks ?? [];
    if (named.length > 0 && named.every((n) => n <= checks.length)) return;
    refused.push({
      index: i,
      reason: "unknown_check",
      message: `${name(i)} repeats a finding with ${checks.length} closing ${checks.length === 1 ? "check" : "checks"}. In failingChecks, give the numbers of the checks that still fail, from 1 to ${checks.length}. A case that those checks do not name is not this finding.`,
    });
  });
  const fresh = result.findings.flatMap((f, i) =>
    f.earlierFindingId ? [] : [i],
  );
  if (!lastHead) return refused;
  for (const i of fresh) {
    const f = result.findings[i];
    if (!f.reproduction) {
      refused.push({
        index: i,
        reason: "no_test",
        message: `${name(i)}: it has no reproduction. A new finding in a fix review needs a test in a new file that passes at the last reviewed head \`${lastHead.slice(0, 7)}\` and fails at this head, with \`proof\` set to \`reproduced\`.`,
      });
      continue;
    }
    const { reproduction } = f;
    const test = await (async () =>
      runAtBothHeads(await ctx.getSandbox(environment), {
        lastHead,
        headSha: result.headSha,
        reproduction,
        testCommand: (await reviewProfile(String(repo))).testCommand,
      }))().catch(
      (): TwoHead => ({ ran: false, reason: "The test could not run." }),
    );
    if (test.ran && brokenByPush(test)) {
      f.reproduction.twoHead = {
        lastHead,
        exitAtLastHead: test.exitAtLastHead,
        exitAtHead: test.exitAtHead,
      };
    } else {
      refused.push({ ...testRefusal(name(i), lastHead, test), index: i });
    }
  }
  return refused;
}

// Ends every review, on GitHub and in evals, because Eve 0.68's GitHub channel
// cannot ask a turn for structured output. agent/hooks/review-records.ts saves
// the result from this tool's output, and the model sees only the report.
export default defineTool({
  description:
    "Submit the finished review with its internal workflow check and one repair check for each finding. This tool records only the public review result and returns the report to give as your reply.",
  inputSchema: reviewSubmission,
  label: {
    start: ({ headSha, score }) =>
      `Submit the review of ${headSha.slice(0, 9)}: ${score}/5`,
  },
  async execute(input, ctx) {
    // The CLI hook checks the head loaded by checkout_snapshot. Its target
    // comes from the authenticated snapshot, rather than PR context messages.
    if (!cliReviewId(ctx)) {
      // Compaction can replace the original context messages. Routing keeps
      // the verified target for this turn and refreshes it for a joined push.
      const target = route.get();
      if (
        target?.turnId !== ctx.session.turn.id ||
        target.headSha !== input.headSha
      )
        throw new Error(
          "Submit the head named by the current turn's verified review target.",
        );
    }
    // Parse with the public schema to keep internal checks out of persisted
    // results, PR reports, check summaries, and the admin.
    const result = reviewResult.parse(input);
    // One refusal for each turn, so a Linear outage or a missing tool never
    // loses a review.
    const linear = linearTurn(ctx.session.turn.id);
    if (linear.keys.length > 0 && !linear.tried && !linear.refused) {
      noteLinear(ctx.session.turn.id, { refused: true });
      logLine("info", "review.issue_unread", {
        sessionId: ctx.session.id,
        turnId: ctx.session.turn.id,
        keys: linear.keys.length,
      });
      throw new Error(
        `This change names ${linear.keys.join(", ")}, and this turn made no Linear call. Read the issue and its comments with the Linear tools, check its Done-when list against the head, and submit again.`,
      );
    }
    // Only the tool says what a test showed at both heads.
    for (const f of result.findings) delete f.reproduction?.twoHead;
    // The PR's records decide what a GitHub review may submit. An API turn,
    // such as an eval, and a CLI turn have no such records.
    if (
      !cliReviewId(ctx) &&
      typeof ctx.session.auth.current?.attributes.repository === "string"
    ) {
      const refused = await refusals(result, ctx);
      for (const { reason, test } of refused) {
        logLine("info", "review.finding_refused", {
          sessionId: ctx.session.id,
          turnId: ctx.session.turn.id,
          reason,
          exitAtLastHead: test?.ran ? test.exitAtLastHead : null,
          exitAtHead: test?.ran ? test.exitAtHead : null,
        });
      }
      if (refused.length > 0) {
        throw new Error(
          [
            "The review records refuse part of this result. Change it and submit again.",
            ...refused.map((r) => `- ${r.message}`),
            "Correct incomplete repair evidence or invalid references. For each new defect outside the admission rules, put a note in the summary starting with `Not blocking:`. Give its file:line, related earlier reference, and one sentence. Exclude the note from the score. Mark a Done-when item that only a note fails as `not checked`.",
          ].join("\n"),
        );
      }
    }
    return { result, report: formatReport(result) };
  },
  toModelOutput: (output) => ({ type: "text", value: output.report }),
});
