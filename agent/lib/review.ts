import { z } from "zod";

export const sha = z
  .string()
  .regex(/^[0-9a-f]{40}$/, "a full 40-character SHA");

// The optional context that a review can do without, as the report
// names it.
export const CONTEXT_SOURCES: Record<
  ReviewResult["unavailableContext"][number]["source"],
  string
> = {
  linear: "Linear issue",
  lessons: "Area lessons",
};

// The result that submit_review records: every High finding and at most 2
// Medium findings. Further Mediums and Low notes go in the summary.
export const reviewResult = z
  .object({
    headSha: sha.describe("The head SHA that checkout_pr checked out."),
    score: z
      .number()
      .int()
      .min(1)
      .max(5)
      .describe("Merge confidence for this head, from 1 to 5."),
    scoreReasons: z
      .array(z.string())
      .describe("Each reason for a score below 5. Empty at 5."),
    findings: z
      .array(
        z.object({
          earlierFindingId: z
            .string()
            .uuid()
            .optional()
            .describe(
              "For a repeat, copy the earlier finding's findingId, even when its code or location changed. The record links a repeat only by this ID. Leave it out for a new defect, also one on an earlier finding's line.",
            ),
          severity: z.enum(["high", "medium"]),
          location: z.string().describe("file:line"),
          defect: z
            .string()
            .describe(
              'The problem in one plain sentence: what is wrong. For a shared cause, name the input representation, the mechanism that interprets it, and why it leaves the next case. Name the cause across cases, not only the latest case, program, option, or line. Start with the references of earlier findings with that cause, including fixed examples, such as "The same cause as F3 and F5:".',
            ),
          trigger: z
            .string()
            .describe(
              "A concrete example of the input, state, or sequence that this code meets in use and that causes the failure, such as a value or a user action. For defects that share a cause, each new example with its file:line, concrete input, and incorrect result.",
            ),
          failure: z
            .string()
            .describe(
              "The impact: what a user or an operator sees, or what happens to stored data.",
            ),
          evidence: z
            .string()
            .describe(
              "The command and its result, or the exact source lines with their file:line.",
            ),
          proof: z
            .enum(["reproduced", "read"])
            .describe(
              "`reproduced` when a command of this review showed this failure at the reviewed head, and then give it in `reproduction`. `read` when only the code shows it, and then leave `reproduction` out.",
            ),
          reproduction: z
            .object({
              command: z.string().trim().min(1).max(2000),
              test: z
                .object({
                  path: z.string().trim().min(1).max(500),
                  content: z.string().min(1).max(10000),
                })
                .optional(),
              exitCode: z.number().int(),
              output: z.string().max(4000),
              // What submit_review saw when it ran the command at both heads.
              // The tool sets it and drops a value that the model gives.
              twoHead: z
                .object({
                  lastHead: sha,
                  exitAtLastHead: z.number().int(),
                  exitAtHead: z.number().int(),
                })
                .optional()
                .describe("Set by submit_review. Leave it out."),
            })
            .optional()
            .describe(
              "The focused reproduction that you ran on this reviewed head. Required when `proof` is `reproduced`. Give the complete command, its actual exit code and focused output. For a test you wrote, include its relative path and complete source so the artifact does not depend on the sandbox surviving. Use synthetic inputs and omit credentials and private data. Leave it out when `proof` is `read`. A new finding in a fix review needs it: submit_review runs the command at the last reviewed head and at this head, and admits the finding only when it passes there and fails here. For that test, unless checkout gave a `testContract`, the command is the profile's `testCommand` with the test file in place of `<file>` (a `<package>` command takes the file's path inside that package; a Rust test takes `-p <package> --test <name>` in place of `<filter>`, after `cd <package folder> && ` below the root), or `node --test <file>` without one. Only Vitest, node:test, and Cargo can prove it, and a refusal gives the exact command.",
            ),
          // The finding's fixed definition of done. The first report
          // stores it, and a repeat can only name its numbers.
          closingChecks: z
            .array(z.string().trim().min(1))
            .min(1)
            .optional()
            .describe(
              'For a new finding: the checks that close it. Each check is one input or state at one named place, with the result that it must give, such as "`rate-index.tsx:361`: a $150 fallback price shows the ‡ mark". Give one check for each failing place and example in the trigger, with the file:line of that place in the check, and one for the closest valid case that must keep working. A later review runs exactly these checks and marks the finding fixed when each one passes, so a case that you leave out stays out. Leave it out for a repeat.',
            ),
          failingChecks: z
            .array(z.number().int().min(1))
            .min(1)
            .optional()
            .describe(
              "For a repeat of a finding that lists closing checks: the numbers of the checks that still fail at this head. Leave it out for a new finding.",
            ),
          // The fix direction that each report shows after the evidence.
          // Findings saved before it have none.
          fix: z
            .string()
            .trim()
            .min(1)
            .describe(
              "The repair direction you would implement yourself: actual existing files/functions, the condition, value, or ownership transition to change, affected proved cases, and completion checks. Verify the actual identity, accepted input, or committed state that owns the consumer's meaning, not only a convenient proxy. Preserve the closest valid case the repair could reject, overwrite, or hide, rather than an unrelated happy path. Include supported sibling scope and replay-relevant uncertainty. Generic instructions to coordinate or align are insufficient. Normally one to three short sentences; bounded wider repairs can use more. After two earlier findings share the cause, including fixed examples, replace the failing mechanism across cases. More rules for that mechanism do not qualify. If no concrete replacement is supported, give the ownership or input-contract alternatives and effects. On related follow-ups, distinguish insufficient advice, omitted implementation, repair regression, and changed scope. Quote earlier advice when changing it and explain the evidence. Preserve explicit constraints and accepted limits. No patch, invented API, parallel registry without need, or silent narrowing of behavior.",
            ),
        }),
      )
      .describe(
        "Every High finding and at most 2 Medium findings, most impact first. New defects that one change fixes share one finding, which names their cause at the level where one change fixes every example and gives each one's example in its trigger. Write each field in short plain sentences, and explain each technical term in a few plain words the first time it appears.",
      ),
    commands: z.array(z.object({ command: z.string(), exitCode: z.number() })),
    fixedFindings: z
      .array(
        z.object({
          findingId: z.string().uuid(),
          evidence: z.string().trim().min(1),
        }),
      )
      .optional()
      .describe(
        "Earlier findings whose fix you verified on this head. Copy their findingId and give the code or test evidence. Omission, dismissal, an accepted limit, or a resolved thread is not a verified fix.",
      ),
    doneWhen: z.array(
      z.object({
        item: z.string(),
        status: z.enum(["met", "not met", "not checked"]),
        note: z
          .string()
          .describe(
            "Evidence at this head and what remains unverified. For a changed handoff, identify the actual downstream producer and whether its input, permission, feature, and state guards accept the entry's actor and state. A queued job alone does not prove its promised output.",
          ),
      }),
    ),
    // The "What this PR changes" section that each report leads with.
    overview: z
      .object({
        purpose: z
          .string()
          .trim()
          .min(1)
          .describe(
            "One or two plain sentences: what the whole PR is for, from its Linear issue or its description, and its code, and its practical effect for users or operators.",
          ),
        changes: z
          .array(
            z.object({
              behavior: z
                .string()
                .trim()
                .min(1)
                .describe(
                  "One behavior that the PR changes, in plain words. Explain each technical term that it needs.",
                ),
              verified: z
                .string()
                .trim()
                .min(1)
                .optional()
                .describe(
                  "How this review verified the behavior at this head: a command and its result, or the code that you read. Omit it when only the issue or the PR states the behavior.",
                ),
            }),
          )
          .min(1)
          .max(5)
          .describe(
            "The PR's changed behaviors, grouped by behavior, not by file. At most 5.",
          ),
      })
      .describe(
        "What the whole PR changes, for a reader who has not opened the diff. Give it also when you find no defect, and in a later review.",
      ),
    summary: z.string(),
    checksNotRun: z
      .array(
        z.object({
          check: z.string().trim().min(1),
          reason: z.string().trim().min(1),
        }),
      )
      .max(5)
      .describe(
        "Each check that a finding, a Done-when item, or a changed behavior needed, and that the sandbox could not run, or ran only against a fake. Leave out a check that you chose not to run, and a command that failed first and passed later. Empty when there is none.",
      ),
    unavailableContext: z
      .array(
        z.object({
          source: z.enum(["linear", "lessons"]),
          reason: z
            .string()
            .trim()
            .min(1)
            .describe(
              "Why the review could not use it, and what it used instead, in one sentence.",
            ),
        }),
      )
      .describe(
        "Each optional context that this review could not use: the Linear issue or the area lessons. Empty when it used both.",
      ),
  })
  // The label that each report gives a finding's evidence stays equal to what
  // the finding attaches.
  .superRefine((result, ctx) => {
    result.findings.forEach((f, i) => {
      if ((f.proof === "reproduced") === Boolean(f.reproduction)) return;
      ctx.addIssue({
        code: "custom",
        path: ["findings", i, "proof"],
        message: `Finding ${i + 1} (\`${f.location}\`) ${
          f.reproduction
            ? "has `proof: read` and a `reproduction`. Set `proof` to `reproduced` when that command showed the failure at this head. Otherwise leave `reproduction` out."
            : "has `proof: reproduced` and no `reproduction`. Give the command that showed the failure, with its exit code and output, in `reproduction`. When only the code shows the failure, set `proof` to `read`."
        }`,
      });
    });
  })
  .refine(
    (result) =>
      result.findings.filter((f) => f.severity === "medium").length <= 2,
    {
      message:
        "Submit at most 2 Medium findings. Put each further Medium in the summary as a Low note with its file:line.",
      path: ["findings"],
    },
  )
  .refine(
    (result) =>
      new Set(result.unavailableContext.map((u) => u.source)).size ===
      result.unavailableContext.length,
    {
      message:
        "List each unavailable context once, with one reason that covers it.",
      path: ["unavailableContext"],
    },
  )
  .refine((result) => result.score === 5 || result.scoreReasons.length > 0, {
    message: "Name each reason for a score below 5.",
    path: ["scoreReasons"],
  })
  .refine((result) => result.score < 5 || result.findings.length === 0, {
    message: "A score of 5 means no Medium or High finding.",
    path: ["score"],
  })
  .refine(
    (result) =>
      result.doneWhen.every(
        (d) =>
          d.status !== "not met" ||
          // The note gives the finding's file:line in backticks, so the
          // match is exact: no longer line number or path can pass for it.
          result.findings.some(
            (f) =>
              f.severity === "high" && d.note.includes(`\`${f.location}\``),
          ),
      ),
    {
      message:
        "A Done-when item that is not met in normal use is a High finding. Submit that High finding and give its exact file:line in backticks in the item's note, such as `src/a.ts:3`, or mark the item met and give its Low note when only a Low trigger fails it.",
      path: ["doneWhen"],
    },
  )
  .refine((result) => result.score < 5 || result.scoreReasons.length === 0, {
    message: "A score of 5 has no reasons. Give a lower score for a reason.",
    path: ["scoreReasons"],
  })
  .refine(
    (result) => {
      const highs = result.findings.filter((f) => f.severity === "high");
      return highs.length === 0 || result.score <= (highs.length > 1 ? 2 : 3);
    },
    {
      message:
        "One High finding scores 3 or lower, and more than one scores 2 or lower.",
      path: ["score"],
    },
  );

export type ReviewResult = z.infer<typeof reviewResult>;

/** How each report, thread, check and the admin show a defect's reference. */
export const findingRef = (ref: number) => `F${ref}`;

export interface EarlierFinding {
  /** The concrete copy to name when verifying a fix, independent of references. */
  findingId?: string;
  /**
   * The defect's references on its PR, lowest first: one, unless a history
   * rebuild joined two defects that reports had shown apart.
   */
  refs: number[];
  /**
   * Each review report that showed the finding, oldest first, with the
   * `file:line` it gave and when it posted. Two reports of one head can both
   * have a finding 1.
   */
  reports: {
    head: string;
    number: number | null;
    location: string;
    at: string;
  }[];
  severity: string;
  location: string;
  claim: string;
  // The input, state, or sequence that the report named. Null for a
  // historical finding that stored none.
  trigger?: string | null;
  /** Historical advice from the selected copy, not proof at the current head. */
  fix?: string | null;
  /**
   * The closing checks of the defect's first report. A repeat never
   * changes them. Null for a finding saved before them.
   */
  closingChecks?: string[] | null;
  dismissed?: boolean;
  sourceHead?: string | null;
  failure: string;
  status: "open" | "fixed";
  fixedAt: string | null;
  // The first comment of each GitHub review thread that the defect's copies
  // posted, oldest first. A repeat or a history rebuild can give it several.
  commentIds?: number[];
  /** Known threads whose state and replies could not be read. */
  unreadCommentIds?: number[];
  // Those threads' state and the replies by people in them, when they were
  // read, oldest first.
  threads?: {
    resolved: boolean;
    resolvedBy?: string | null;
    replies: Reply[];
  }[];
}

export interface Reply {
  author: string;
  at: string;
  body: string;
}

/**
 * The finding history that an older version of the agent left out of a
 * review's record: findings without triggers, with the rest in the summary, or
 * no `fixed_findings`. Nothing reads the summary back into a record.
 */
export type MissingHistory = "findings" | "fixes";

export function missingHistory(record: {
  fixedFindings: unknown;
  untriggered: boolean;
}): MissingHistory[] {
  return [
    ...(record.untriggered ? (["findings"] as const) : []),
    ...(record.fixedFindings == null ? (["fixes"] as const) : []),
  ];
}

/**
 * An earlier review that saved a result: its head, its summary, what it said
 * the PR changes, and the finding history that its record lacks.
 */
export interface ReviewedHead {
  head: string;
  at: string;
  summary: string | null;
  overview?: ReviewResult["overview"] | null;
  missing?: MissingHistory[];
  /** The findings that the review reported, new and repeated. */
  findings?: number;
}

/**
 * How a saved result of a later review differs from the reviews before it, from
 * the review records. A finding goes by its references, or by its `file:line`
 * without one.
 */
export interface SinceLastReview {
  /** The last reviewed head. */
  head: string;
  /** The earlier findings that this review verified as fixed. */
  fixed: (NamedFinding & {
    severity: "high" | "medium" | "low";
    claim: string;
    evidence: string;
  })[];
  /** This report's findings that repeat an earlier finding. */
  repeated: NamedFinding[];
  /** This report's other findings. */
  fresh: NamedFinding[];
  /** Each other earlier finding that the records do not show as fixed. */
  unreported: (NamedFinding & { dismissed: boolean })[];
}

export interface NamedFinding {
  refs: number[];
  location: string;
}

/**
 * Whether the next review is a fix review: the last review reported
 * findings, so the push answers them. A fix review checks the fixes and
 * submits a new finding only when the push broke behavior that worked at the
 * last reviewed head. After a clean review, the changes are new work.
 */
export const followsFindings = (reviewed: readonly ReviewedHead[]) =>
  (reviewed.at(-1)?.findings ?? 0) > 0;

/**
 * The PR's files that changed since the last reviewed head. Both inputs are
 * `git diff --name-only --no-renames -z` output: the PR's files at either head
 * (`base...head` and `base...since`, joined), and the files that differ between
 * the two heads. A file that the PR restored to its base content stays, because
 * the PR changed it at the earlier head. A file that only a merge of the base
 * changed is not the PR's, so it is left out.
 */
export function filesChangedSince(prFiles: string, changed: string): string[] {
  const pr = new Set(prFiles.split("\0").filter(Boolean));
  return changed.split("\0").filter((file) => file && pr.has(file));
}

/** `file:line`, or the file alone when the location has no line. */
export const formatLocation = (file: string, line: number | null) =>
  line === null ? file : `${file}:${line}`;

/** Splits `file:line` or `file:start-end`. Any other location is a file only. */
export function parseLocation(location: string): {
  file: string;
  line: number | null;
} {
  const trimmed = location.trim().replace(/^`|`$/g, "");
  const match = /^(.+?):(\d+)(?:-\d+)?$/.exec(trimmed);
  return match
    ? { file: match[1], line: Number(match[2]) }
    : { file: trimmed, line: null };
}
