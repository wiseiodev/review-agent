CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"repo" text GENERATED ALWAYS AS (coalesce(substring(target from '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'), target)) STORED NOT NULL,
	"target" text NOT NULL,
	"before" jsonb,
	"after" jsonb
);
--> statement-breakpoint
CREATE TABLE "cli_logins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"secret_hash" text NOT NULL,
	"login" text,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cli_review_prs" (
	"review_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"head_sha" text NOT NULL,
	"exact" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cli_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"actor" text NOT NULL,
	"branch" text NOT NULL,
	"base_sha" text NOT NULL,
	"tree_sha" text NOT NULL,
	"mode" text NOT NULL,
	"instructions" text NOT NULL,
	"predecessor_id" uuid,
	"configuration" jsonb,
	"payload" jsonb,
	"generated_files" text[] DEFAULT '{}' NOT NULL,
	"base_generated_files" text[],
	"status" text DEFAULT 'queued' NOT NULL,
	"session_id" text,
	"result" jsonb,
	"model" text,
	"cost_usd" numeric(12, 6),
	"usage_steps" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cli_tokens" (
	"hash" text PRIMARY KEY NOT NULL,
	"login" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "escapes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"fix_pr" integer NOT NULL,
	"reviewed_pr" integer NOT NULL,
	"review_id" uuid NOT NULL,
	"files" text[] NOT NULL,
	"failure_class" text NOT NULL,
	"lesson_id" uuid,
	"eval_case" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"earlier_finding_id" uuid,
	"review_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"context" text,
	"first_finding_id" uuid NOT NULL,
	"severity" text NOT NULL,
	"position" integer,
	"ref" integer,
	"file" text NOT NULL,
	"line" integer,
	"claim" text NOT NULL,
	"trigger" text,
	"failure" text NOT NULL,
	"evidence" text NOT NULL,
	"proof" text,
	"reproduction" json,
	"fix" text,
	"closing_checks" jsonb,
	"failing_checks" jsonb,
	"status" text DEFAULT 'open' NOT NULL,
	"resolved_sha" text,
	"dismissed_at" timestamp with time zone,
	"dismissed_by" text,
	"dismissed_reason" text,
	"github_comment_id" bigint
);
--> statement-breakpoint
CREATE TABLE "lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"position" integer NOT NULL,
	"area" text NOT NULL,
	"area_globs" text[] NOT NULL,
	"kind" text NOT NULL,
	"trigger" text,
	"consequence" text,
	"guard" text NOT NULL,
	"source" text NOT NULL,
	"source_ref" text,
	"retired_at" timestamp with time zone,
	CONSTRAINT "lessons_kind" CHECK ("lessons"."kind" in ('checklist', 'failure_mode')),
	CONSTRAINT "lessons_source" CHECK ("lessons"."source" in ('escape', 'dismissal', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "pull_requests" (
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"title" text NOT NULL,
	"author" text,
	"opened_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pull_requests_repo_pr_pk" PRIMARY KEY("repo","pr")
);
--> statement-breakpoint
CREATE TABLE "repo_settings" (
	"repo" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"cli_service_projects" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trigger_policy" text DEFAULT 'every_push' NOT NULL,
	"gate_mode" text DEFAULT 'advisory' NOT NULL,
	"block_severity" text DEFAULT 'high' NOT NULL,
	"monthly_budget_usd" numeric(10, 2),
	"gpt_route" text DEFAULT 'terra' NOT NULL,
	"sandbox_vcpus" integer DEFAULT 4 NOT NULL,
	"pr_review_limit" integer DEFAULT 5,
	"finding_thread_limit" integer DEFAULT 3 NOT NULL,
	"node_version" text DEFAULT '24.22.1' NOT NULL,
	"package_manager" text DEFAULT 'pnpm@11.18.0' NOT NULL,
	"rust_toolchain" text,
	"install_command" text DEFAULT 'pnpm install --frozen-lockfile' NOT NULL,
	"test_command" text,
	CONSTRAINT "repo_settings_pr_review_limit" CHECK ("repo_settings"."pr_review_limit" > 0),
	CONSTRAINT "repo_settings_finding_thread_limit" CHECK ("repo_settings"."finding_thread_limit" between 0 and 50),
	CONSTRAINT "repo_settings_node_version" CHECK ("repo_settings"."node_version" ~ '^[0-9]+[.][0-9]+[.][0-9]+$'),
	CONSTRAINT "repo_settings_package_manager" CHECK ("repo_settings"."package_manager" ~ '^(npm|pnpm)@[0-9]+[.][0-9]+[.][0-9]+$'),
	CONSTRAINT "repo_settings_rust_toolchain" CHECK ("repo_settings"."rust_toolchain" ~ '^([0-9]+[.][0-9]+[.][0-9]+|nightly-[0-9]{4}-[0-9]{2}-[0-9]{2})$'),
	CONSTRAINT "repo_settings_gpt_route" CHECK ("repo_settings"."gpt_route" in ('terra', 'sol', 'astra', 'luna')),
	CONSTRAINT "repo_settings_sandbox_vcpus" CHECK ("repo_settings"."sandbox_vcpus" in (2, 4, 8)),
	CONSTRAINT "repo_settings_trigger_policy" CHECK ("repo_settings"."trigger_policy" in ('every_push', 'run_checks', 'mentions')),
	CONSTRAINT "repo_settings_gate_mode" CHECK ("repo_settings"."gate_mode" in ('advisory', 'blocking', 'paused')),
	CONSTRAINT "repo_settings_block_severity" CHECK ("repo_settings"."block_severity" in ('high', 'medium', 'low'))
);
--> statement-breakpoint
CREATE TABLE "review_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"head_sha" text NOT NULL,
	"push" boolean NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text NOT NULL,
	"head_committed_at" timestamp with time zone NOT NULL,
	"trigger" text NOT NULL,
	"author_agent" text,
	"author_model" text,
	"route_rule_id" uuid,
	"reviewer_model" text NOT NULL,
	"refused_model" text,
	"session_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"cost_usd" numeric(12, 6),
	"compacted" boolean DEFAULT false NOT NULL,
	"generation_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"commands" jsonb,
	"done_when" jsonb,
	"fixed_findings" jsonb,
	"names_repeats" boolean DEFAULT false NOT NULL,
	"summary" text,
	"overview" jsonb,
	"checks_not_run" jsonb,
	"unavailable_context" jsonb,
	"score" integer,
	"score_reasons" text[],
	"check_run_id" bigint,
	"conclusion" text,
	"github_review_id" bigint,
	"posted_at" timestamp with time zone,
	"stage_events" jsonb
);
--> statement-breakpoint
CREATE TABLE "route_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"paths" text[] NOT NULL,
	"match" text NOT NULL,
	"model_override" text,
	"reasoning" text NOT NULL,
	"cost_limit_usd" numeric(8, 2) NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "route_rules_match" CHECK ("route_rules"."match" in ('all', 'any')),
	CONSTRAINT "route_rules_reasoning" CHECK ("route_rules"."reasoning" in ('low', 'medium', 'high', 'xhigh'))
);
--> statement-breakpoint
ALTER TABLE "cli_review_prs" ADD CONSTRAINT "cli_review_prs_review_id_cli_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."cli_reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escapes" ADD CONSTRAINT "escapes_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escapes" ADD CONSTRAINT "escapes_lesson_id_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lessons"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_first_finding_id_findings_id_fk" FOREIGN KEY ("first_finding_id") REFERENCES "public"."findings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_route_rule_id_route_rules_id_fk" FOREIGN KEY ("route_rule_id") REFERENCES "public"."route_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_at_idx" ON "audit_events" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "cli_review_pr_unique" ON "cli_review_prs" USING btree ("review_id","repo","pr");--> statement-breakpoint
CREATE INDEX "cli_reviews_repo_branch_idx" ON "cli_reviews" USING btree ("repo","branch");--> statement-breakpoint
CREATE UNIQUE INDEX "escapes_repo_fix_reviewed_unique" ON "escapes" USING btree ("repo","fix_pr","reviewed_pr");--> statement-breakpoint
CREATE INDEX "findings_repo_pr_status_idx" ON "findings" USING btree ("repo","pr","status");--> statement-breakpoint
CREATE INDEX "lessons_repo_area_idx" ON "lessons" USING btree ("repo","area");--> statement-breakpoint
CREATE INDEX "review_requests_head" ON "review_requests" USING btree ("repo","head_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "reviews_session_turn_unique" ON "reviews" USING btree ("session_id","turn_id");--> statement-breakpoint
CREATE INDEX "reviews_repo_pr_idx" ON "reviews" USING btree ("repo","pr");--> statement-breakpoint
CREATE INDEX "route_rules_repo_position_idx" ON "route_rules" USING btree ("repo","position");