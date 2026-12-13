import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  json,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { CliConfiguration } from "../cli-configuration";
import type { Snapshot } from "../cli-snapshot";
import type { EscapeCase } from "../escapes";
import type { ReviewResult } from "../review";

export const cliLogins = pgTable("cli_logins", {
  id: uuid("id").primaryKey(),
  secretHash: text("secret_hash").notNull(),
  login: text("login"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const cliTokens = pgTable("cli_tokens", {
  hash: text("hash").primaryKey(),
  login: text("login").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// Local snapshots have no PR until GitHub receives the work. Keeping their
// records separate preserves PR history, finding references, and gate counts.
export const cliReviews = pgTable(
  "cli_reviews",
  {
    id: uuid("id").primaryKey(),
    repo: text("repo").notNull(),
    actor: text("actor").notNull(),
    branch: text("branch").notNull(),
    baseSha: text("base_sha").notNull(),
    treeSha: text("tree_sha").notNull(),
    mode: text("mode").notNull(),
    instructions: text("instructions").notNull(),
    predecessorId: uuid("predecessor_id"),
    configuration: jsonb("configuration").$type<CliConfiguration>(),
    payload: jsonb("payload").$type<Snapshot>(),
    generatedFiles: text("generated_files").array().notNull().default([]),
    // The generated files that a base that the CLI uploaded left out. Null for
    // a review saved before the column.
    baseGeneratedFiles: text("base_generated_files").array(),
    status: text("status")
      .$type<
        | "queued"
        | "running"
        | "cancelling"
        | "completed"
        | "failed"
        | "cancelled"
      >()
      .notNull()
      .default("queued"),
    sessionId: text("session_id"),
    result: jsonb("result").$type<ReviewResult>(),
    model: text("model"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }),
    usageSteps: jsonb("usage_steps").$type<import("../cost").ReviewUsage>(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("cli_reviews_repo_branch_idx").on(table.repo, table.branch),
  ],
);

export const cliReviewPrs = pgTable(
  "cli_review_prs",
  {
    reviewId: uuid("review_id")
      .references(() => cliReviews.id, { onDelete: "cascade" })
      .notNull(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    exact: boolean("exact").notNull(),
  },
  (table) => [
    uniqueIndex("cli_review_pr_unique").on(
      table.reviewId,
      table.repo,
      table.pr,
    ),
  ],
);

// Each value list in its admin order. The admin's forms validate against it.
export const TRIGGER_POLICIES = [
  "every_push",
  "run_checks",
  "mentions",
] as const;
export const GATE_MODES = ["advisory", "blocking", "paused"] as const;
export const SEVERITIES = ["high", "medium", "low"] as const;
export const GPT_ROUTES = ["terra", "sol", "astra", "luna"] as const;
export const RULE_MATCHES = ["all", "any"] as const;
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const LESSON_KINDS = ["checklist", "failure_mode"] as const;

export type TriggerPolicy = (typeof TRIGGER_POLICIES)[number];
export type GateMode = (typeof GATE_MODES)[number];
export type Severity = (typeof SEVERITIES)[number];
export type Conclusion = "success" | "failure" | "neutral";
export type SandboxVcpus = 2 | 4 | 8;

export const REVIEW_STAGES = [
  "queued",
  "preparing",
  "reviewing",
  "verifying",
  "publishing",
] as const;
export type ReviewStage = (typeof REVIEW_STAGES)[number];
// A stage lasts until the next event, and the last one until finished_at.
export interface StageEvent {
  stage: ReviewStage;
  at: string;
}

export const DEFAULT_VCPUS: SandboxVcpus = 4;
export const DEFAULT_THREAD_LIMIT = 3;

// The review sandbox's snapshot has this Node and package manager. A
// repository's profile can set others, which checkout_pr installs. Both reach a
// shell, so each value must match its pattern.
export const DEFAULT_NODE_VERSION = "24.22.1";
export const DEFAULT_PACKAGE_MANAGER = "pnpm@11.18.0";
export const DEFAULT_INSTALL_COMMAND = "pnpm install --frozen-lockfile";
export const NODE_VERSION = /^\d+\.\d+\.\d+$/;
export const PACKAGE_MANAGER = /^(npm|pnpm)@\d+\.\d+\.\d+$/;
// A Rust repository's toolchain: an exact release or a dated nightly.
// Enrollment takes the default when rust-toolchain.toml names none.
export const DEFAULT_RUST_TOOLCHAIN = "1.100.1";
export const RUST_TOOLCHAIN = /^(?:\d+\.\d+\.\d+|nightly-\d{4}-\d{2}-\d{2})$/;

// The admin edits these, and the GitHub channel reads them for each event
// (agent/lib/settings.ts), so the next review follows a change.
export const repoSettings = pgTable(
  "repo_settings",
  {
    repo: text("repo").primaryKey(),
    enabled: boolean("enabled").default(true).notNull(),
    cliServiceProjects: jsonb("cli_service_projects")
      .$type<string[]>()
      .default([])
      .notNull(),
    triggerPolicy: text("trigger_policy")
      .$type<TriggerPolicy>()
      .default("every_push")
      .notNull(),
    // A paused repository starts no review. In blocking mode, an undismissed
    // finding at the blocking severity or above fails the check.
    gateMode: text("gate_mode").$type<GateMode>().default("advisory").notNull(),
    blockSeverity: text("block_severity")
      .$type<Severity>()
      .default("high")
      .notNull(),
    // Null sets no budget. A review starts only while the repository's review
    // cost in the current UTC calendar month is below the budget.
    monthlyBudgetUsd: numeric("monthly_budget_usd", {
      precision: 10,
      scale: 2,
      mode: "number",
    }),
    // The reviewer for a Claude-written or unknown PR (GPT_ROUTE_MODELS in
    // agent/lib/models.ts).
    gptRoute: text("gpt_route")
      .$type<(typeof GPT_ROUTES)[number]>()
      .default("terra")
      .notNull(),
    // The vCPUs of the review sandbox, each with 2 GB of memory. Vercel bills
    // the memory for each minute that the sandbox runs.
    sandboxVcpus: integer("sandbox_vcpus")
      .$type<SandboxVcpus>()
      .default(DEFAULT_VCPUS)
      .notNull(),
    // After a PR has this many reviews, a push starts no review, and a comment
    // that names the agent still starts one. Null sets no limit.
    prReviewLimit: integer("pr_review_limit").default(5),
    // The new finding threads that each review opens. A repeat of a
    // defect with an open thread takes that thread and does not count. The
    // review's body gives the other findings in full, so 0 opens no thread.
    findingThreadLimit: integer("finding_thread_limit")
      .default(DEFAULT_THREAD_LIMIT)
      .notNull(),
    // The repository's profile: the Node, package manager, and Rust
    // toolchain of its review sandbox, and the commands that a review runs. A
    // null Rust toolchain installs no Rust. A null test command means that the
    // review takes it from the repository's rules.
    nodeVersion: text("node_version").default(DEFAULT_NODE_VERSION).notNull(),
    packageManager: text("package_manager")
      .default(DEFAULT_PACKAGE_MANAGER)
      .notNull(),
    rustToolchain: text("rust_toolchain"),
    installCommand: text("install_command")
      .default(DEFAULT_INSTALL_COMMAND)
      .notNull(),
    testCommand: text("test_command"),
  },
  (table) => [
    check("repo_settings_pr_review_limit", sql`${table.prReviewLimit} > 0`),
    check(
      "repo_settings_finding_thread_limit",
      sql`${table.findingThreadLimit} between 0 and 50`,
    ),
    check(
      "repo_settings_node_version",
      sql`${table.nodeVersion} ~ '^[0-9]+[.][0-9]+[.][0-9]+$'`,
    ),
    check(
      "repo_settings_package_manager",
      sql`${table.packageManager} ~ '^(npm|pnpm)@[0-9]+[.][0-9]+[.][0-9]+$'`,
    ),
    check(
      "repo_settings_rust_toolchain",
      sql`${table.rustToolchain} ~ '^([0-9]+[.][0-9]+[.][0-9]+|nightly-[0-9]{4}-[0-9]{2}-[0-9]{2})$'`,
    ),
    check(
      "repo_settings_gpt_route",
      sql`${table.gptRoute} in ('terra', 'sol', 'astra', 'luna')`,
    ),
    check(
      "repo_settings_sandbox_vcpus",
      sql`${table.sandboxVcpus} in (2, 4, 8)`,
    ),
    check(
      "repo_settings_trigger_policy",
      sql`${table.triggerPolicy} in ('every_push', 'run_checks', 'mentions')`,
    ),
    check(
      "repo_settings_gate_mode",
      sql`${table.gateMode} in ('advisory', 'blocking', 'paused')`,
    ),
    check(
      "repo_settings_block_severity",
      sql`${table.blockSeverity} in ('high', 'medium', 'low')`,
    ),
  ],
);

// A review takes the first rule, by position, that matches its changed paths.
// "all" matches when every path matches a glob, and "any" when one does.
export const routeRules = pgTable(
  "route_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repo: text("repo").notNull(),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    paths: text("paths").array().notNull(),
    match: text("match").$type<(typeof RULE_MATCHES)[number]>().notNull(),
    // Replaces the author-based reviewer when set.
    modelOverride: text("model_override"),
    reasoning: text("reasoning")
      .$type<(typeof REASONING_EFFORTS)[number]>()
      .notNull(),
    costLimitUsd: numeric("cost_limit_usd", {
      precision: 8,
      scale: 2,
      mode: "number",
    }).notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    index("route_rules_repo_position_idx").on(table.repo, table.position),
    check("route_rules_match", sql`${table.match} in ('all', 'any')`),
    check(
      "route_rules_reasoning",
      sql`${table.reasoning} in ('low', 'medium', 'high', 'xhigh')`,
    ),
  ],
);

// One review is one turn: an eval session has one turn, and a GitHub PR session
// gets a turn for each event it reviews.
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    baseSha: text("base_sha").notNull(),
    headSha: text("head_sha").notNull(),
    // Orders the PR's reviewed heads when its finding history is rebuilt.
    headCommittedAt: timestamp("head_committed_at", {
      withTimezone: true,
    }).notNull(),
    trigger: text("trigger").notNull(),
    // The agent and model that ran most of the sessions in the PR's Entire
    // checkpoints (agent/lib/route.ts). Null when none could be read.
    authorAgent: text("author_agent"),
    authorModel: text("author_model"),
    // Null when no rule matched or the route could not be read.
    routeRuleId: uuid("route_rule_id").references(() => routeRules.id),
    reviewerModel: text("reviewer_model").notNull(),
    // The model that refused the review (agent/lib/refusal.ts). reviewer_model
    // then names the fallback that ran the review.
    refusedModel: text("refused_model"),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    status: text("status")
      .$type<"running" | "completed" | "failed" | "cancelled">()
      .default("running")
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // AI Gateway upstream_inference_cost summed over generationIds. Null when a
    // generation could not be read. The IDs stay for a recount.
    costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }),
    // The turn compacted its context. Eve 0.68 gives no generation ID for a
    // compaction model call, so cost_usd can leave that call out.
    compacted: boolean("compacted").default(false).notNull(),
    generationIds: text("generation_ids")
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    commands: jsonb("commands").$type<ReviewResult["commands"]>(),
    doneWhen: jsonb("done_when").$type<ReviewResult["doneWhen"]>(),
    // Null for a result that an older version saved without fix
    // verifications. Each report labels that review.
    fixedFindings:
      jsonb("fixed_findings").$type<ReviewResult["fixedFindings"]>(),
    // The history links this result's findings to earlier ones only by their
    // earlierFindingId. False for a result that an older version saved, whose
    // findings also repeat an earlier one by its line.
    namesRepeats: boolean("names_repeats").default(false).notNull(),
    summary: text("summary"),
    // What the PR changes. Null for a review saved before it.
    overview: jsonb("overview").$type<ReviewResult["overview"]>(),
    // The checks that the sandbox could not run. Null for a review
    // saved before it.
    checksNotRun: jsonb("checks_not_run").$type<ReviewResult["checksNotRun"]>(),
    // The optional context that the review could not use. Null for a
    // review saved before it.
    unavailableContext: jsonb("unavailable_context").$type<
      ReviewResult["unavailableContext"]
    >(),
    // The rest of the result, so a dismissal or a gate change can show the
    // check again without a new review.
    score: integer("score"),
    scoreReasons: text("score_reasons").array(),
    // The check run on the reviewed head, and its last conclusion. Null when
    // the check run could not start, and for a review without one, such as an
    // eval's.
    checkRunId: bigint("check_run_id", { mode: "number" }),
    conclusion: text("conclusion").$type<Conclusion>(),
    // The PR review that gives the result in full, so the check links to it.
    // Null until the review posts, and when it could not post.
    githubReviewId: bigint("github_review_id", { mode: "number" }),
    // When that PR review posted, so a reply that cites only a finding's
    // reference answers the newest report that a person could read.
    postedAt: timestamp("posted_at", { withTimezone: true }),
    // When a GitHub review entered each stage, in order. Null for an API
    // review.
    stageEvents: jsonb("stage_events").$type<StageEvent[]>(),
  },
  (table) => [
    uniqueIndex("reviews_session_turn_unique").on(
      table.sessionId,
      table.turnId,
    ),
    index("reviews_repo_pr_idx").on(table.repo, table.pr),
  ],
);

// A reviewed PR's facts from GitHub, which the review records do not hold. The
// admin's analytics read each PR when it has no row, and again until it merges
// (app/_lib/pulls.ts).
export const pullRequests = pgTable(
  "pull_requests",
  {
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    title: text("title").notNull(),
    // Null when GitHub no longer has the author's account.
    author: text("author"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.repo, table.pr] })],
);

// first_finding_id is the finding's own id the first time a defect is found,
// and that first finding's id on each later review that repeats it. context
// holds a hash of each of the four lines around the line, to tell identical
// lines apart.
export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey(),
    earlierFindingId: uuid("earlier_finding_id"),
    reviewId: uuid("review_id")
      .references(() => reviews.id, { onDelete: "cascade" })
      .notNull(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    fingerprint: text("fingerprint").notNull(),
    context: text("context"),
    firstFindingId: uuid("first_finding_id")
      .references((): AnyPgColumn => findings.id)
      .notNull(),
    severity: text("severity").$type<Severity>().notNull(),
    // The finding's number in its review's report, which replies cite. Null
    // for findings saved before the report numbered them.
    position: integer("position"),
    // The defect's reference on its PR, F<ref>: each report, thread,
    // check and the admin show it, and a repeat takes it, so it never depends
    // on a report's order. A copy never changes the reference that its
    // report showed, and no number is reused. Null until a save whose history
    // rebuild succeeds numbers the finding (findingRefs).
    ref: integer("ref"),
    file: text("file").notNull(),
    line: integer("line"),
    claim: text("claim").notNull(),
    // Null for historical findings whose trigger was not stored. Each report
    // labels their review, which also stored at most 3 findings.
    trigger: text("trigger"),
    failure: text("failure").notNull(),
    evidence: text("evidence").notNull(),
    // Whether a command of the review showed the failure. Null for
    // findings saved before it.
    proof: text("proof").$type<ReviewResult["findings"][number]["proof"]>(),
    // A focused command or test attached to this finding. Its review owns the
    // head SHA. JSON (not JSONB) retains escaped zero bytes in command output.
    // Historical findings have no artifact.
    reproduction:
      json("reproduction").$type<
        ReviewResult["findings"][number]["reproduction"]
      >(),
    // The fix direction that the review gave. Null for findings saved before
    // it.
    fix: text("fix"),
    // The checks that close the finding, which its first report gave. A repeat
    // stores none, and names the numbers of the checks that still fail. Null
    // for findings saved before them.
    closingChecks: jsonb("closing_checks").$type<string[]>(),
    failingChecks: jsonb("failing_checks").$type<number[]>(),
    // "escaped": the PR merged with the finding, and a later fix PR changed
    // its lines (agent/lib/escapes.ts). The replay keeps it.
    status: text("status")
      .$type<"open" | "fixed" | "superseded" | "escaped">()
      .default("open")
      .notNull(),
    resolvedSha: text("resolved_sha"),
    // Kept apart from status, so the replay never clears a dismissal. A
    // dismissal covers every copy of the defect (one first_finding_id).
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedBy: text("dismissed_by"),
    dismissedReason: text("dismissed_reason"),
    // The first comment of the GitHub review thread that shows the finding.
    // A repeat whose earlier thread is still unresolved keeps that thread's
    // comment. Null for a finding without a thread, such as an eval's.
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
  },
  (table) => [
    index("findings_repo_pr_status_idx").on(table.repo, table.pr, table.status),
  ],
);

// One row for each admin change: the GitHub login that made it, when, and the
// changed values before and after.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    // The repository that the change is in, so the Changes page lists only
    // the person's repositories. Each target starts with it:
    // `owner/name`, then nothing, `: ` and a name, or `#` and a PR. The
    // database computes it, so a deployment whose writers predate the column
    // still records it. A target without a repository keeps the whole
    // target, which names no enrolled repository, so nobody sees the row.
    repo: text("repo")
      .generatedAlwaysAs(
        sql`coalesce(substring(target from '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'), target)`,
      )
      .notNull(),
    target: text("target").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
  },
  (table) => [index("audit_events_at_idx").on(table.at)],
);

// One checklist item or one failure mode of a repository's path area. Rows with
// the same repo and area form the area's lesson. A checklist item keeps its
// text in guard, and its trigger and consequence are null. agent/lib/memory.ts
// recalls the areas whose globs match a PR's changed paths.
export const lessons = pgTable(
  "lessons",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repo: text("repo").notNull(),
    position: integer("position").notNull(),
    area: text("area").notNull(),
    areaGlobs: text("area_globs").array().notNull(),
    kind: text("kind").$type<(typeof LESSON_KINDS)[number]>().notNull(),
    trigger: text("trigger"),
    consequence: text("consequence"),
    guard: text("guard").notNull(),
    source: text("source").$type<"escape" | "dismissal" | "manual">().notNull(),
    // A link to the source, such as a fix PR.
    sourceRef: text("source_ref"),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    index("lessons_repo_area_idx").on(table.repo, table.area),
    check("lessons_kind", sql`${table.kind} in ('checklist', 'failure_mode')`),
    check(
      "lessons_source",
      sql`${table.source} in ('escape', 'dismissal', 'manual')`,
    ),
  ],
);

// A defect that a reviewed PR added and a later fix(...) PR changed. The
// eval case holds the reviewed PR and the fixed lines, so a team can write an
// eval that reviews the PR again.
export const escapes = pgTable(
  "escapes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repo: text("repo").notNull(),
    fixPr: integer("fix_pr").notNull(),
    reviewedPr: integer("reviewed_pr").notNull(),
    // The reviewed PR's latest completed review.
    reviewId: uuid("review_id")
      .references(() => reviews.id)
      .notNull(),
    files: text("files").array().notNull(),
    failureClass: text("failure_class").notNull(),
    lessonId: uuid("lesson_id").references(() => lessons.id),
    evalCase: jsonb("eval_case").$type<EscapeCase>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("escapes_repo_fix_reviewed_unique").on(
      table.repo,
      table.fixPr,
      table.reviewedPr,
    ),
  ],
);

// Each review request that the channel sent to a PR's session, under the PR's
// send lock. A check run belongs to a commit, so it cannot show which PR asked
// for a review. The row can. A turn settles its rows at its first model call. A
// queued push review of an older head is superseded only when its PR has a
// pending request for the newer head and no other request waits on the older
// head.
export const reviewRequests = pgTable(
  "review_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    repo: text("repo").notNull(),
    pr: integer("pr").notNull(),
    headSha: text("head_sha").notNull(),
    push: boolean("push").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
  },
  (table) => [index("review_requests_head").on(table.repo, table.headSha)],
);
