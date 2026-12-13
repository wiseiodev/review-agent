import type { ModelMessage } from "ai";
import { and, asc, eq, isNull } from "drizzle-orm";
import { defineState } from "eve/context";
import type { CliConfiguration } from "./cli-configuration";
import { cliReview, cliReviewId } from "./cli-reviews";
import type { Usage } from "./cost";
import { getDb } from "./db/client";
import { repoSettings, routeRules } from "./db/schema";
import { githubJson, githubRead, prConversation } from "./github";
import { logLine } from "./log";
import { CLAUDE, GPT_ROUTE_MODELS, isModelId, type ModelId } from "./models";
import { pushDelivery, reviewTarget, type Target } from "./target";

type Reasoning = (typeof routeRules.$inferSelect)["reasoning"];
type GptRoute = (typeof repoSettings.$inferSelect)["gptRoute"];

const STAGES = new Map([
  ["production", "prod"],
  ["preview", "preview"],
]);

/**
 * The tags of each Gateway call. AI Gateway's spend report groups by tag, so
 * the `review-agent:` tag separates the agent's production, eval, and
 * development spend. A call outside a review, a thread reply or a lesson draft,
 * adds its work, so the review tag's cost matches the review records. `eve
 * eval` sets EVE_EVALUATION on the local server that it starts. A local server
 * has no VERCEL_ENV. The `project:` and `stage:` tags group the spend with the
 * team's other apps. The project has no custom environment.
 */
export function gatewayTags({
  work,
  environment = process.env.EVE_EVALUATION === "1"
    ? "eval"
    : (process.env.VERCEL_ENV ?? "development"),
}: {
  work?: "reply" | "lesson" | "cli";
  environment?: string;
} = {}) {
  return [
    `review-agent:${environment}${work ? `:${work}` : ""}`,
    "project:review-agent",
    `stage:${STAGES.get(environment) ?? "local"}`,
  ];
}

// Each call tries Bedrock first, and then the model's maker when Bedrock fails
// or refuses it. `only` keeps the call off every other provider that serves the
// model, such as Azure. Without `sessionAffinity: false`, a session that fell
// back stays on that provider ahead of `order`.
const gatewayOptions = (model: ModelId, tags: string[]) => {
  const providers = ["bedrock", model.split("/")[0]];
  return { only: providers, order: providers, sessionAffinity: false, tags };
};

// Each OpenAI model takes its reasoning effort from the route. The Gateway's
// OpenAI route enforces strict JSON schemas, which reject a tool with an
// optional field, so each GPT call turns that check off.
const providerOptions = (
  model: ModelId,
  effort: Reasoning,
  tags: string[],
) => ({
  gateway: gatewayOptions(model, tags),
  ...(model.startsWith("openai/")
    ? {
        openai: {
          forceReasoning: true,
          reasoningEffort: effort,
          strictJsonSchema: false,
        },
      }
    : {}),
});

// A review that no rule routes: another repository, a message that names no
// PR, a PR that GitHub could not read, or one with more files than GitHub
// lists. $10 was the session limit before routing.
const FALLBACK = { reasoning: "high", costLimitUsd: 10 } as const;

// The newest 100 checkpoints decide the author, which bounds the GitHub reads
// for a very long PR.
const MAX_CHECKPOINTS = 100;

// GitHub's compare lists at most this many files.
export const MAX_COMPARE_FILES = 300;

export interface Author {
  agent: string;
  model: string | null;
}

export interface Route {
  turnId: string;
  repository: string | null;
  headSha: string | null;
  // Whether a push to the PR started the turn (pushDelivery), so the review
  // of a newer push can supersede it before it starts.
  push: boolean;
  authorAgent: string | null;
  authorModel: string | null;
  rule: { id: string; name: string } | null;
  model: ModelId;
  reasoning: Reasoning;
  costLimitUsd: number;
  // Each model call's model and token usage, by event ID. A retried step
  // calls the model again and emits new IDs, so each attempt counts once.
  steps: Record<string, { model: string; usage: Usage }>;
}

// The running turn's route, for agent/hooks/review-records.ts and
// agent/hooks/cost-limit.ts.
export const route = defineState<Route | null>(
  "review-agent.route",
  () => null,
);

/**
 * Chooses the reviewer for one turn and stores the route for the hooks. Each
 * review is one turn, so the next review follows a changed setting or rule.
 * Each later step keeps the turn's route. A push that steers the turn joins it
 * without another turn.started, so a step whose input names a new head routes
 * the turn again for that head.
 */
export async function routeReview(
  turnId: string,
  ctx: {
    session: {
      id: string;
      auth?: {
        current?: {
          authenticator: string;
          attributes: Record<string, unknown>;
        } | null;
      };
    };
    channel: { kind?: string; continuationToken?: string };
    messages: readonly ModelMessage[];
  },
) {
  const localId = cliReviewId(ctx);
  const local = localId ? await cliReview(localId) : null;
  const target = local
    ? { repo: local.repo, base: local.baseSha, head: local.treeSha, pr: null }
    : reviewTarget(ctx.messages, ctx.channel.kind);
  // A reply in a review thread is not a review (agent/instructions.md).
  const tags = gatewayTags({
    work: localId
      ? "cli"
      : prConversation(ctx.channel.continuationToken)?.rootCommentId
        ? "reply"
        : undefined,
  });
  const current = route.get();
  if (
    current?.turnId === turnId &&
    (!target || target.head === current.headSha)
  ) {
    return modelSelection(current.model, current.reasoning, tags);
  }
  const { checkpoints, files, ...found } = target
    ? await findRoute(
        target,
        local?.payload?.files.map((file) => file.path),
        local?.configuration ?? undefined,
      ).catch((error: unknown) => {
        console.warn("Could not route the review", {
          sessionId: ctx.session.id,
          turnId,
          error,
        });
        return fallback();
      })
    : fallback();
  const routed: Route = {
    ...found,
    turnId,
    repository: target?.repo ?? null,
    headSha: target?.head ?? null,
    push: ctx.channel.kind === "channel:github" && pushDelivery(ctx.messages),
    // A new head keeps the turn's spending, because one turn is one review.
    steps: current?.turnId === turnId ? current.steps : {},
  };
  route.update(() => routed);
  logLine("info", "review.routed", {
    sessionId: ctx.session.id,
    turnId,
    repository: routed.repository,
    headSha: routed.headSha,
    authorAgent: routed.authorAgent,
    authorModel: routed.authorModel,
    checkpoints,
    files,
    rule: routed.rule?.name ?? null,
    model: routed.model,
    reasoning: routed.reasoning,
    costLimitUsd: routed.costLimitUsd,
  });
  return modelSelection(routed.model, routed.reasoning, tags);
}

/** A model, its reasoning effort, and its provider options for Eve. */
export function modelSelection(
  model: ModelId,
  reasoning: Reasoning,
  tags = gatewayTags(),
) {
  return {
    model,
    reasoning,
    modelOptions: { providerOptions: providerOptions(model, reasoning, tags) },
  };
}

async function findRoute(
  { repo, base, head }: Target,
  paths?: string[],
  configuration?: CliConfiguration,
) {
  const db = getDb();
  const [pr, [settings], rules] = await Promise.all([
    (paths
      ? Promise.resolve({ checkpoints: [], files: paths })
      : readPullRequest(repo, base, head)
    ).catch((error: unknown) => {
      console.warn("Could not read the PR to route it", { repo, head, error });
      return { checkpoints: [], files: [] };
    }),
    configuration
      ? [{ gptRoute: configuration.gptRoute }]
      : db
          .select({ gptRoute: repoSettings.gptRoute })
          .from(repoSettings)
          .where(eq(repoSettings.repo, repo)),
    configuration
      ? Promise.resolve(configuration.rules)
      : db
          .select()
          .from(routeRules)
          .where(and(eq(routeRules.repo, repo), isNull(routeRules.retiredAt)))
          .orderBy(asc(routeRules.position)),
  ]);
  const checkpoints = pr.checkpoints.slice(-MAX_CHECKPOINTS);
  const author = majorityAuthor(await checkpointSessions(repo, checkpoints));
  const rule = matchRule(rules, pr.files);
  return {
    authorAgent: author?.agent ?? null,
    authorModel: author?.model ?? null,
    rule: rule ? { id: rule.id, name: rule.name } : null,
    model: reviewerModel(
      author,
      settings?.gptRoute ?? "terra",
      rule?.modelOverride ?? null,
    ),
    reasoning: rule?.reasoning ?? FALLBACK.reasoning,
    costLimitUsd: rule?.costLimitUsd ?? FALLBACK.costLimitUsd,
    checkpoints: checkpoints.length,
    files: pr.files.length,
  };
}

function fallback() {
  return {
    authorAgent: null,
    authorModel: null,
    rule: null,
    model: reviewerModel(null, "terra", null),
    reasoning: FALLBACK.reasoning,
    costLimitUsd: FALLBACK.costLimitUsd,
    checkpoints: 0,
    files: 0,
  };
}

// The checkpoint IDs, oldest first, and the changed paths between the base and
// the head. GitHub pages the commits and lists the files on the first page.
export async function readPullRequest(
  repo: string,
  base: string,
  head: string,
) {
  const messages: string[] = [];
  let files: CompareFile[] = [];
  for (let page = 1; ; page++) {
    const body = await githubJson<{
      total_commits: number;
      commits: { commit: { message: string } }[];
      files?: CompareFile[];
    }>(`/repos/${repo}/compare/${base}...${head}?per_page=100&page=${page}`);
    if (page === 1) files = body.files ?? [];
    messages.push(...body.commits.map((c) => c.commit.message));
    if (body.commits.length < 100 || messages.length >= body.total_commits) {
      break;
    }
  }
  const checkpoints = messages.flatMap((message) =>
    [...message.matchAll(/^Entire-Checkpoint: (\w+)$/gm)].map((m) => m[1]),
  );
  return { checkpoints: [...new Set(checkpoints)], files: changedPaths(files) };
}

interface CompareFile {
  filename: string;
  previous_filename?: string;
}

/**
 * Each changed path, and the old path of a renamed file, so a move out of an
 * infrastructure folder still matches it. A full list may have been cut off,
 * so it gives no paths and the review takes the fallback route.
 */
export function changedPaths(files: readonly CompareFile[]): string[] {
  if (files.length >= MAX_COMPARE_FILES) return [];
  return files.flatMap((f) =>
    f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
  );
}

// Entire keeps each checkpoint on its own ref, sharded by the ID's last two
// characters. Each session's metadata names its agent and model. A checkpoint
// that cannot be read counts as unknown. Reads run 10 checkpoints at a time.
async function checkpointSessions(
  repo: string,
  ids: readonly string[],
): Promise<Partial<Author>[]> {
  const sessionsOf = async (id: string) => {
    const ref = `refs/entire/checkpoints/${id.slice(-2)}/${id}`;
    const read = async (path: string) =>
      (
        await githubRead(
          `/repos/${repo}/contents/${path}?ref=${ref}`,
          "application/vnd.github.raw+json",
        )
      ).json();
    try {
      const { sessions = [] } = (await read("metadata.json")) as {
        sessions?: { metadata: string }[];
      };
      return (await Promise.all(
        sessions.map((s) => read(s.metadata.replace(/^\//, ""))),
      )) as Partial<Author>[];
    } catch {
      return [];
    }
  };
  const sessions: Partial<Author>[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    const batch = await Promise.all(ids.slice(i, i + 10).map(sessionsOf));
    sessions.push(...batch.flat());
  }
  return sessions;
}

/**
 * The sessions vote by model family first, because the route inverts the
 * family: Claude Code, Codex and Cursor on GPT are three agents but two
 * families. The GPT family wins only when it ran most sessions, so a tie goes
 * to the GPT route. The winning family's most common agent and that agent's
 * most common model name the author.
 */
export function majorityAuthor(
  sessions: readonly Partial<Author>[],
): Author | null {
  const known = sessions.filter((s) => s.agent);
  const gpt = known.filter(isGpt);
  const voters =
    gpt.length * 2 > known.length ? gpt : known.filter((s) => !isGpt(s));
  const agent = mostCommon(voters.map((s) => s.agent));
  if (!agent) return null;
  return {
    agent,
    model: mostCommon(
      voters.filter((s) => s.agent === agent).map((s) => s.model),
    ),
  };
}

// Codex, or any agent on a GPT model.
function isGpt(author: Partial<Author>): boolean {
  return /codex|gpt|openai/i.test(`${author.agent} ${author.model}`);
}

// The first value to reach the highest count wins a tie.
function mostCommon(values: readonly (string | null | undefined)[]) {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [value, count] of counts) {
    if (best === null || count > (counts.get(best) ?? 0)) best = value;
  }
  return best;
}

/**
 * A Codex- or GPT-written PR goes to Claude. A Claude-written, other or
 * unknown PR goes to the GPT route. A rule's override replaces both, unless it
 * names no reviewer model.
 */
export function reviewerModel(
  author: Author | null,
  gptRoute: GptRoute,
  override: string | null,
): ModelId {
  if (override && isModelId(override)) return override;
  if (author && isGpt(author)) return CLAUDE;
  return GPT_ROUTE_MODELS[gptRoute];
}

export function matchRule<T extends { paths: string[]; match: "all" | "any" }>(
  rules: readonly T[],
  files: readonly string[],
): T | undefined {
  return rules.find((rule) => {
    const hit = (file: string) => rule.paths.some((g) => matchesGlob(file, g));
    return rule.match === "all"
      ? files.length > 0 && files.every(hit)
      : files.some(hit);
  });
}

/** `**` matches any number of folders, including none. `*` stays in one. */
export function matchesGlob(path: string, glob: string): boolean {
  const source = glob.replace(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/g, (token) =>
    token === "**/"
      ? "(?:.*/)?"
      : token === "**"
        ? ".*"
        : token === "*"
          ? "[^/]*"
          : `\\${token}`,
  );
  return new RegExp(`^${source}$`).test(path);
}
