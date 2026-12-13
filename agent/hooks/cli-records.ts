import { eq } from "drizzle-orm";
import { defineState } from "eve/context";
import { call } from "eve/events";
import { defineHook, type HookContext, type HookEvent } from "eve/hooks";
import { toolResultFrom } from "eve/tools";
import { cliReview, cliReviewId, linkOpenCliReviews } from "../lib/cli-reviews";
import { usageCost } from "../lib/cost";
import { getDb } from "../lib/db/client";
import { cliReviews } from "../lib/db/schema";
import { logLine } from "../lib/log";
import { turnRefusal } from "../lib/refusal";
import { route } from "../lib/route";
import checkoutSnapshot from "../tools/checkout_snapshot";
import submitReview from "../tools/submit_review";

const loadedHead = defineState("air-cli.head", () => "");
const reviewTurn = defineState("air-cli.turn", () => "");

export function claimCliTurn(turnId: string) {
  const owner = reviewTurn.get();
  if (owner && owner !== turnId) return false;
  reviewTurn.update(() => turnId);
  return true;
}
async function finish(
  ctx: HookContext,
  status: HookEvent<"turn.settled">["data"]["outcome"],
) {
  const id = cliReviewId(ctx);
  if (!id || reviewTurn.get() !== ctx.session.turn.id) return;
  const row = await cliReview(id);
  const current = route.get();
  const usageSteps = current?.steps ?? {};
  await getDb()
    .update(cliReviews)
    .set({
      status: status === "completed" && !row?.result ? "failed" : status,
      payload: null,
      finishedAt: new Date(),
      usageSteps,
      costUsd: await usageCost(usageSteps),
      model: current
        ? (turnRefusal(current.turnId)?.fallback ?? current.model)
        : null,
    })
    .where(eq(cliReviews.id, id));
  if (row)
    await linkOpenCliReviews(row.repo, row.branch).catch(() =>
      logLine("warn", "cli.pr_link_failed", { reviewId: id }),
    );
}

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const id = cliReviewId(ctx);
      if (!id) return;
      const row = await cliReview(id);
      if (
        !row?.payload ||
        row.actor !== ctx.session.auth.current?.principalId ||
        !claimCliTurn(ctx.session.turn.id)
      ) {
        ctx.cancel();
        return;
      }
      if (row.status === "cancelling") {
        ctx.cancel();
        return;
      }
      loadedHead.update(() => "");
      await getDb()
        .update(cliReviews)
        .set({ status: "running", sessionId: ctx.session.id })
        .where(eq(cliReviews.id, id));
    },
    async "call.settled"(event, ctx) {
      const id = cliReviewId(ctx);
      if (!id || reviewTurn.get() !== ctx.session.turn.id) return;
      const result = call(ctx.view, event.data.callId);
      const loaded = toolResultFrom(result, checkoutSnapshot);
      if (loaded) loadedHead.update(() => loaded.output.headSha);
      const submitted = toolResultFrom(result, submitReview);
      if (!submitted) return;
      // The review ends without a result, so it fails.
      if (
        !loadedHead.get() ||
        submitted.output.result.headSha !== loadedHead.get()
      ) {
        logLine("error", "cli.result_mismatched", { reviewId: id });
        return;
      }
      await getDb()
        .update(cliReviews)
        .set({ result: submitted.output.result })
        .where(eq(cliReviews.id, id));
    },
    "turn.settled": (event, ctx) => finish(ctx, event.data.outcome),
  },
});
