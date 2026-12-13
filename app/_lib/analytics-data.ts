import {
  and,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  lt,
  min,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";
import { getDb } from "../../agent/lib/db/client";
import {
  cliReviews,
  findings,
  pullRequests,
  reviews,
} from "../../agent/lib/db/schema";
import { repoAccess } from "./access";
import {
  type Defect,
  defects,
  type FindingRow,
  type MergeRow,
  palette,
  type UsageRow,
} from "./analytics";
import { type Filters, type Params, parseFilters } from "./filters";
import { fromGithub, readPulls } from "./pulls";

const COLOR_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export interface Scope {
  filters: Filters;
  // The repositories that the person can read and the filter keeps. Each
  // query takes its repositories from here.
  repos: string[];
  visible: string[];
  authors: string[];
  // Reviewed PRs whose current title, author, and merge time GitHub did not
  // give.
  unread: number;
}

export const onPull = (repo: PgColumn, pr: PgColumn) =>
  and(eq(pullRequests.repo, repo), eq(pullRequests.pr, pr));

/** The filters of a page, over the repositories that the person can read. */
export async function analyticsScope(
  params: Params,
  now = new Date(),
): Promise<Scope> {
  const visible = [...(await repoAccess()).repos.keys()];
  const db = getDb();
  const unread = await readPulls(visible);
  const [[onPr], [local], authors, actors] = await Promise.all([
    db
      .select({ first: min(reviews.startedAt) })
      .from(reviews)
      .where(and(inArray(reviews.repo, visible), fromGithub)),
    db
      .select({ first: min(cliReviews.startedAt) })
      .from(cliReviews)
      .where(inArray(cliReviews.repo, visible)),
    db
      .selectDistinct({ name: pullRequests.author })
      .from(pullRequests)
      .where(inArray(pullRequests.repo, visible)),
    db
      .selectDistinct({ name: cliReviews.actor })
      .from(cliReviews)
      .where(inArray(cliReviews.repo, visible)),
  ]);
  const starts = [onPr.first, local.first].flatMap((at) => at ?? []);
  const filters = parseFilters(params, {
    visible,
    first: starts.length
      ? new Date(Math.min(...starts.map((at) => at.getTime())))
      : null,
    firstOnPr: onPr.first,
    now,
  });
  return {
    filters,
    repos: filters.repos.length > 0 ? filters.repos : visible,
    visible,
    authors: [
      ...new Set([...authors, ...actors].flatMap(({ name }) => name ?? [])),
    ].sort((a, b) => a.localeCompare(b)),
    unread,
  };
}

const byAuthor = ({ filters }: Scope, column: PgColumn) =>
  filters.authors.length > 0 ? inArray(column, filters.authors) : undefined;

// From the start of the period before, so one read serves the comparison too.
const inPeriods = ({ filters }: Scope, column: PgColumn) =>
  and(
    gte(column, filters.previousFrom ?? filters.from),
    lt(column, filters.to),
  );

const inPeriod = ({ filters }: Scope, column: PgColumn) =>
  and(gte(column, filters.from), lt(column, filters.to));

/** Splits rows into the period and the one before it, null without one. */
export function split<T>(
  { filters }: Scope,
  rows: T[],
  at: (row: T) => Date,
): { now: T[]; before: T[] | null } {
  return {
    now: rows.filter((r) => at(r) >= filters.from),
    before: filters.previousFrom && rows.filter((r) => at(r) < filters.from),
  };
}

/**
 * The filters as a condition on `reviews`. The query joins `pullRequests` with
 * `onPull`.
 */
export const selectedReviews = (scope: Scope) =>
  and(
    inArray(reviews.repo, scope.repos),
    inPeriod(scope, reviews.startedAt),
    byAuthor(scope, pullRequests.author),
  );

/** The PR reviews of the period and of the one before it, newest first. */
export const loadReviews = (scope: Scope) =>
  getDb()
    .select({
      id: reviews.id,
      repo: reviews.repo,
      pr: reviews.pr,
      title: pullRequests.title,
      author: pullRequests.author,
      mergedAt: pullRequests.mergedAt,
      headSha: reviews.headSha,
      status: reviews.status,
      score: reviews.score,
      authorAgent: reviews.authorAgent,
      reviewerModel: reviews.reviewerModel,
      startedAt: reviews.startedAt,
      finishedAt: reviews.finishedAt,
      costUsd: reviews.costUsd,
    })
    .from(reviews)
    .leftJoin(pullRequests, onPull(reviews.repo, reviews.pr))
    .where(
      and(
        inArray(reviews.repo, scope.repos),
        fromGithub,
        inPeriods(scope, reviews.startedAt),
        byAuthor(scope, pullRequests.author),
      ),
    )
    .orderBy(desc(reviews.startedAt));

/** The stage events of each review of the period, by its ID. */
async function loadStages(scope: Scope) {
  const rows = await getDb()
    .select({ id: reviews.id, stageEvents: reviews.stageEvents })
    .from(reviews)
    .where(
      and(
        inArray(reviews.repo, scope.repos),
        inPeriod(scope, reviews.startedAt),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.stageEvents]));
}

/**
 * Each report of each defect that a review of the period, or of the one
 * before it, first found. A later report decides the outcome, so it counts
 * also when its review is outside the period.
 */
export async function loadFindings(scope: Scope): Promise<FindingRow[]> {
  const first = alias(findings, "first");
  const rows = await getDb()
    .select({
      id: findings.id,
      reviewId: findings.reviewId,
      firstFindingId: findings.firstFindingId,
      status: findings.status,
      dismissedAt: findings.dismissedAt,
      severity: first.severity,
      repo: first.repo,
      pr: first.pr,
      author: pullRequests.author,
      foundAt: reviews.startedAt,
    })
    .from(findings)
    .innerJoin(first, eq(first.id, findings.firstFindingId))
    .innerJoin(reviews, eq(reviews.id, first.reviewId))
    .leftJoin(pullRequests, onPull(first.repo, first.pr))
    .where(
      and(
        inArray(first.repo, scope.repos),
        fromGithub,
        inPeriods(scope, reviews.startedAt),
        byAuthor(scope, pullRequests.author),
      ),
    );
  return rows.map(({ dismissedAt, ...row }) => ({
    ...row,
    dismissed: dismissedAt !== null,
  }));
}

/** The reviews of the period with their stage events, and their findings. */
export async function loadPerformance(scope: Scope) {
  const [loaded, found, stages] = await Promise.all([
    loadReviews(scope),
    loadFindings(scope),
    loadStages(scope),
  ]);
  return {
    reviews: split(scope, loaded, (r) => r.startedAt).now.map((r) => ({
      ...r,
      stageEvents: stages.get(r.id) ?? null,
    })),
    findings: found,
  };
}

/** The reviewed PRs that merged in the period or in the one before it. */
export async function loadMerges(scope: Scope): Promise<MergeRow[]> {
  const rows = await getDb()
    .select({
      repo: pullRequests.repo,
      pr: pullRequests.pr,
      author: pullRequests.author,
      openedAt: pullRequests.openedAt,
      mergedAt: pullRequests.mergedAt,
    })
    .from(pullRequests)
    .where(
      and(
        inArray(pullRequests.repo, scope.repos),
        isNotNull(pullRequests.mergedAt),
        inPeriods(scope, pullRequests.mergedAt),
        byAuthor(scope, pullRequests.author),
      ),
    );
  return rows.flatMap((r) =>
    r.mergedAt ? [{ ...r, mergedAt: r.mergedAt }] : [],
  );
}

/** The newest dismissals of the defects, with the reason of each one. */
export const latestDismissals = (ids: string[], limit: number) =>
  getDb()
    .select({
      id: findings.id,
      reviewId: findings.reviewId,
      claim: findings.claim,
      reason: findings.dismissedReason,
    })
    .from(findings)
    .where(and(inArray(findings.id, ids), isNotNull(findings.dismissedAt)))
    .orderBy(desc(findings.dismissedAt))
    .limit(limit);

/** Every review of the period that can cost money: on a PR and from AIR. */
export async function loadUsage(scope: Scope) {
  const [onPrs, local] = await Promise.all([
    getDb()
      .select({
        repo: reviews.repo,
        pr: reviews.pr,
        status: reviews.status,
        startedAt: reviews.startedAt,
        developer: pullRequests.author,
        model: reviews.reviewerModel,
        costUsd: reviews.costUsd,
      })
      .from(reviews)
      .leftJoin(pullRequests, onPull(reviews.repo, reviews.pr))
      .where(and(selectedReviews(scope), fromGithub)),
    getDb()
      .select({
        repo: cliReviews.repo,
        status: cliReviews.status,
        startedAt: cliReviews.startedAt,
        developer: cliReviews.actor,
        model: cliReviews.model,
        costUsd: cliReviews.costUsd,
      })
      .from(cliReviews)
      .where(
        and(
          inArray(cliReviews.repo, scope.repos),
          inPeriod(scope, cliReviews.startedAt),
          byAuthor(scope, cliReviews.actor),
        ),
      ),
  ]);
  return [
    ...onPrs.map((r) => ({
      ...r,
      type: "pr" as const,
    })),
    // A CLI review that ended before its first model call has no model.
    ...local.map((r) => ({
      ...r,
      type: "cli" as const,
      pr: null,
      model: r.model ?? "",
    })),
  ].sort(
    (a, b) => b.startedAt.getTime() - a.startedAt.getTime(),
  ) satisfies UsageRow[];
}

/**
 * The cost of every review of each PR that has a review in the period, also of
 * its reviews outside the period.
 */
export function loadPrCosts(scope: Scope) {
  const selected = getDb()
    .selectDistinct({ repo: reviews.repo, pr: reviews.pr })
    .from(reviews)
    .leftJoin(pullRequests, onPull(reviews.repo, reviews.pr))
    .where(and(selectedReviews(scope), fromGithub))
    .as("selected");
  return getDb()
    .select({ repo: reviews.repo, pr: reviews.pr, costUsd: reviews.costUsd })
    .from(reviews)
    .innerJoin(
      selected,
      and(eq(selected.repo, reviews.repo), eq(selected.pr, reviews.pr)),
    )
    .where(fromGithub);
}

/** The color of each repository, by its reviews of the last 90 days. */
export async function repoColors({ visible }: Scope) {
  const rows = await getDb()
    .select({ repo: reviews.repo, reviews: count() })
    .from(reviews)
    .where(
      and(
        inArray(reviews.repo, visible),
        fromGithub,
        gte(reviews.startedAt, new Date(Date.now() - COLOR_WINDOW_MS)),
      ),
    )
    .groupBy(reviews.repo);
  return palette(rows.map((r) => [r.repo, r.reviews]));
}

export const SORTS = {
  newest: "Newest first",
  oldest: "Oldest first",
  severity: "Highest severity first",
} as const;
export type Sort = keyof typeof SORTS;

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 } as const;

export function sortDefects(rows: readonly Defect[], sort: Sort): Defect[] {
  const newest = (a: Defect, b: Defect) =>
    b.foundAt.getTime() - a.foundAt.getTime() || a.id.localeCompare(b.id);
  return [...rows].sort((a, b) =>
    sort === "oldest"
      ? -newest(a, b)
      : (sort === "severity"
          ? SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
          : 0) || newest(a, b),
  );
}

/** The defects whose first report, PR, or author contains the text. */
export async function searchDefects(
  text: string,
  rows: readonly Defect[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const pattern = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
  const reference = sql`${findings.repo} || ' #' || ${findings.pr}`;
  const fields: (PgColumn | SQL)[] = [
    findings.claim,
    findings.failure,
    findings.trigger,
    findings.file,
    reference,
    pullRequests.title,
    pullRequests.author,
  ];
  const found = await getDb()
    .select({ id: findings.id })
    .from(findings)
    .leftJoin(pullRequests, onPull(findings.repo, findings.pr))
    .where(
      and(
        inArray(
          findings.id,
          rows.map((d) => d.id),
        ),
        or(...fields.map((field) => ilike(field, pattern))),
      ),
    );
  return new Set(found.map((f) => f.id));
}

/** The text of each defect's first report, by its ID. */
export async function defectText(ids: string[]) {
  if (ids.length === 0) return new Map<string, never>();
  const rows = await getDb()
    .select({
      id: findings.id,
      ref: findings.ref,
      claim: findings.claim,
      file: findings.file,
      line: findings.line,
      commentId: findings.githubCommentId,
      title: pullRequests.title,
    })
    .from(findings)
    .leftJoin(pullRequests, onPull(findings.repo, findings.pr))
    .where(inArray(findings.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

/** The defects that match the Findings tab's own filters, in its order. */
export async function selectDefects(
  scope: Scope,
  params: Params,
): Promise<{ all: Defect[]; selected: Defect[]; sort: Sort }> {
  const all = split(
    scope,
    defects(await loadFindings(scope)),
    (d) => d.foundAt,
  ).now;
  const text = typeof params.q === "string" ? params.q.trim() : "";
  const matches = text ? await searchDefects(text, all) : null;
  const sort: Sort =
    typeof params.sort === "string" && Object.hasOwn(SORTS, params.sort)
      ? (params.sort as Sort)
      : "newest";
  return {
    all,
    sort,
    selected: sortDefects(
      all.filter(
        (d) =>
          (!params.severity || d.severity === params.severity) &&
          (!params.outcome || d.outcome === params.outcome) &&
          (!matches || matches.has(d.id)),
      ),
      sort,
    ),
  };
}
