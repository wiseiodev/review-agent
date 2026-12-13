import { and, eq, inArray, sql } from "drizzle-orm";
import { type ChannelFrom, defineChannel, GET, POST } from "eve/channels";
import { z } from "zod";
import cliPackage from "../../cli/package.json";
import {
  beginCliLogin,
  cliAccess,
  cliLogin,
  completeCliLogin,
  revokeCliToken,
} from "../lib/cli-auth";
import { cliConfiguration, configurationHash } from "../lib/cli-configuration";
import {
  cliReview,
  cliReviewLinks,
  defaultPredecessor,
  eligiblePredecessor,
  linkCliReviews,
} from "../lib/cli-reviews";
import { cliServiceProject } from "../lib/cli-service-auth";
import { notReviewed, snapshotSchema } from "../lib/cli-snapshot";
import { getDb } from "../lib/db/client";
import { cliReviewPrs, cliReviews, repoSettings } from "../lib/db/schema";
import { readGate } from "../lib/settings";

const idSchema = z.string().uuid();
const reply = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-air-cli-version": cliPackage.version,
    },
  });
const denied = () =>
  reply({ error: "Sign in with air login and check repository access." }, 403);
// A service's OIDC token (it has dots) fails verification both when it expired
// and when its project lost its grant, so a failed one keeps the 403.
const signedOut = (request: Request) =>
  request.headers.get("authorization")?.includes(".")
    ? denied()
    : reply(
        { error: "AIR sign-in is missing or expired. Run air login." },
        401,
      );
const safe = (handler: () => Promise<Response>) =>
  handler().catch((error) =>
    reply(
      {
        error:
          "AIR could not complete the request. No successful review is implied.",
      },
      error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503,
    ),
  );

export async function reconcileCliReview(
  row: { id: string; repo: string; actor: string; status: string },
  from: ChannelFrom,
) {
  if (row.status === "cancelling") await from(row.id).cancel();
  if (row.status !== "queued") return;
  await from(row.id).send(
    "Review this local snapshot. Call checkout_snapshot first, then complete the required review steps. The snapshot instructions state the review intent.",
    {
      auth: {
        authenticator: "air-cli",
        principalId: row.actor,
        principalType: cliServiceProject(row.actor) ? "service" : "user",
        attributes: { cliReviewId: row.id, repository: row.repo },
      },
    },
  );
}

export default defineChannel({
  turnPolicy: "queue",
  routes: [
    POST("/eve/v1/air/login", () =>
      safe(async () => reply(await beginCliLogin(), 201)),
    ),
    POST("/eve/v1/air/login/:id", (request, { params }) =>
      safe(async () => {
        const { secret } = z
          .object({ secret: z.string().length(43) })
          .parse(await request.json());
        return reply(await completeCliLogin(idSchema.parse(params.id), secret));
      }),
    ),
    POST("/eve/v1/air/logout", (request) =>
      safe(async () => {
        await revokeCliToken(request);
        return reply({ signedOut: true });
      }),
    ),
    GET("/eve/v1/air/whoami", (request) =>
      safe(async () => {
        const login = await cliLogin(request);
        if (!login) return signedOut(request);
        const repo = new URL(request.url).searchParams.get("repo");
        if (!repo) return reply({ login });
        if (!(await cliAccess(repo, login, true))) return denied();
        const [enrolled] = await getDb()
          .select({ repo: repoSettings.repo })
          .from(repoSettings)
          .where(sql`lower(${repoSettings.repo}) = lower(${repo})`);
        const gate = enrolled ? await readGate(enrolled.repo) : null;
        return reply({
          login,
          repo: enrolled?.repo ?? repo,
          canReview: !!gate && !gate.skip,
          blocked: gate?.skip ?? (gate ? null : "unenrolled"),
        });
      }),
    ),
    POST("/eve/v1/air/reviews", (request, { from }) =>
      safe(async () => {
        const login = await cliLogin(request);
        if (!login) return signedOut(request);
        const text = await request.text();
        if (Buffer.byteLength(text) > 3_000_000)
          return reply({ error: "Snapshot exceeds 3 MB." }, 413);
        const { id, snapshot } = z
          .object({ id: idSchema, snapshot: snapshotSchema })
          .strict()
          .parse(JSON.parse(text));
        if (!(await cliAccess(snapshot.repo, login, true))) return denied();
        const [enrolled] = await getDb()
          .select({ repo: repoSettings.repo })
          .from(repoSettings)
          .where(sql`lower(${repoSettings.repo}) = lower(${snapshot.repo})`);
        if (!enrolled) return reply({ error: "Repository not enrolled." }, 409);
        snapshot.repo = enrolled.repo;
        const existing = await cliReview(id);
        const replay = async (row: NonNullable<typeof existing>) => {
          if (row.actor !== login || row.repo !== snapshot.repo)
            return denied();
          if (
            row.treeSha !== snapshot.treeSha ||
            row.baseSha !== snapshot.baseSha ||
            row.mode !== snapshot.mode ||
            row.instructions !== snapshot.instructions ||
            row.branch !== snapshot.branch ||
            // A request that names no predecessor got the server's choice.
            (snapshot.predecessorId !== undefined &&
              row.predecessorId !== snapshot.predecessorId) ||
            (snapshot.fresh === true && row.predecessorId !== null)
          )
            return reply(
              { error: "This request ID belongs to a different snapshot." },
              409,
            );
          await reconcileCliReview(row, from);
          return reply({
            id,
            status: row.status,
            ...(row.predecessorId && { predecessorId: row.predecessorId }),
          });
        };
        if (existing) return replay(existing);
        if (
          snapshot.predecessorId &&
          !eligiblePredecessor(
            await cliReview(snapshot.predecessorId),
            login,
            snapshot,
          )
        ) {
          return reply(
            {
              error:
                "The predecessor must be your completed review of the same repository, branch, mode, and base.",
            },
            409,
          );
        }
        const gate = await readGate(snapshot.repo);
        if (!gate || gate.skip)
          return reply(
            {
              error: `Review unavailable: ${gate?.skip ?? "repository not enrolled"}.`,
            },
            409,
          );
        const predecessorId =
          snapshot.predecessorId ??
          (snapshot.fresh
            ? undefined
            : ((await defaultPredecessor(login, snapshot)) ?? undefined));
        const accepted = {
          id,
          status: "queued",
          ...(predecessorId && { predecessorId }),
        };
        const inserted = await getDb()
          .insert(cliReviews)
          .values({
            id,
            repo: snapshot.repo,
            actor: login,
            branch: snapshot.branch,
            baseSha: snapshot.baseSha,
            treeSha: snapshot.treeSha,
            mode: snapshot.mode,
            instructions: snapshot.instructions,
            predecessorId,
            configuration: await cliConfiguration(snapshot.repo),
            payload: snapshot,
            generatedFiles: notReviewed(snapshot),
            baseGeneratedFiles:
              snapshot.baseSnapshot?.generated?.map((file) => file.path) ?? [],
          })
          .onConflictDoNothing()
          .returning({ id: cliReviews.id });
        if (!inserted.length) {
          const taken = await cliReview(id);
          return taken
            ? replay(taken)
            : reply(
                { error: "The request reservation could not be read." },
                503,
              );
        }
        if (inserted.length) {
          try {
            await reconcileCliReview(
              { id, repo: snapshot.repo, actor: login, status: "queued" },
              from,
            );
          } catch {
            // Delivery can be accepted even when its response is lost. Retain
            // the same session address. The durable turn claim rejects
            // duplicates.
            return reply({ ...accepted, delivery: "unconfirmed" }, 202);
          }
        }
        return reply(accepted, 202);
      }),
    ),
    GET("/eve/v1/air/reviews/:id", (request, { params, from }) =>
      safe(async () => {
        const login = await cliLogin(request);
        if (!login) return signedOut(request);
        const row = await cliReview(idSchema.parse(params.id));
        if (!row || row.actor !== login || !(await cliAccess(row.repo, login)))
          return denied();
        const links = await cliReviewLinks(row.id);
        const configuration = row.configuration;
        const configurationMatches = configuration
          ? await cliConfiguration(row.repo)
              .then(
                (current) =>
                  configurationHash(current) ===
                  configurationHash(configuration),
              )
              .catch(() => null)
          : null;
        const expired =
          Date.now() - row.startedAt.getTime() > 60 * 60_000 &&
          ["queued", "running", "cancelling"].includes(row.status);
        if (expired)
          await getDb()
            .update(cliReviews)
            .set({ status: "failed", payload: null, finishedAt: new Date() })
            .where(
              and(eq(cliReviews.id, row.id), eq(cliReviews.status, row.status)),
            );
        if (
          !expired &&
          ["queued", "cancelling"].includes(row.status) &&
          (await cliAccess(row.repo, login, true))
        )
          await reconcileCliReview(row, from);
        return reply({
          id: row.id,
          repo: row.repo,
          branch: row.branch,
          baseSha: row.baseSha,
          treeSha: row.treeSha,
          mode: row.mode,
          instructions: row.instructions,
          ...(row.predecessorId && { predecessorId: row.predecessorId }),
          configurationMatches,
          status: expired ? "failed" : row.status,
          result: row.result,
          ...(row.generatedFiles.length && {
            generatedFiles: row.generatedFiles,
          }),
          ...(row.baseGeneratedFiles?.length && {
            baseGeneratedFiles: row.baseGeneratedFiles,
          }),
          model: row.model,
          costUsd: row.costUsd,
          links,
        });
      }),
    ),
    POST("/eve/v1/air/reviews/:id/cancel", (request, { from, params }) =>
      safe(async () => {
        const login = await cliLogin(request);
        if (!login) return signedOut(request);
        const row = await cliReview(idSchema.parse(params.id));
        if (
          !row ||
          row.actor !== login ||
          !(await cliAccess(row.repo, login, true))
        )
          return denied();
        const changed = await getDb()
          .update(cliReviews)
          .set({ status: "cancelling" })
          .where(
            and(
              eq(cliReviews.id, row.id),
              inArray(cliReviews.status, ["queued", "running"]),
            ),
          )
          .returning({ id: cliReviews.id });
        if (changed.length || row.status === "cancelling")
          await reconcileCliReview({ ...row, status: "cancelling" }, from);
        return reply({ id: row.id, cancellationRequested: true });
      }),
    ),
    POST("/eve/v1/air/reviews/:id/link", (request, { params }) =>
      safe(async () => {
        const login = await cliLogin(request);
        if (!login) return signedOut(request);
        const row = await cliReview(idSchema.parse(params.id));
        if (
          !row ||
          row.actor !== login ||
          !(await cliAccess(row.repo, login, true))
        )
          return denied();
        const { pr } = z
          .object({ pr: z.number().int().positive() })
          .parse(await request.json());
        await linkCliReviews(row.repo, pr, row.id);
        const links = await getDb()
          .select()
          .from(cliReviewPrs)
          .where(eq(cliReviewPrs.reviewId, row.id));
        if (!links.some((link) => link.pr === pr))
          return reply(
            { error: "The PR must use a branch in this enrolled repository." },
            409,
          );
        return reply({ id: row.id, status: row.status, links });
      }),
    ),
  ],
});
