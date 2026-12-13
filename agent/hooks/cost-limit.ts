import { defineHook } from "eve/hooks";
import { pricesFor, stepCost } from "../lib/cost";
import { logLine } from "../lib/log";
import { turnRefusal } from "../lib/refusal";
import { route } from "../lib/route";

// Cancels a review when its estimated market cost reaches its rule's limit.
// AI Gateway reports a cost of 0 for BYOK calls, so Eve's session cost limit
// never counts them. As with Eve's limit, the model call that crosses the
// limit finishes and no later call starts. The check runs before each model
// call, so a review that finished on its last call keeps its result. Prices
// are read on each check, so a catalog outage delays the count but loses no
// call. While the catalog is down, the review continues: a pricing outage never
// stops a review.
export default defineHook({
  events: {
    "usage.recorded"(event, ctx) {
      const turnId = event.scope?.turnId;
      const current = route.get();
      if (!turnId || current?.turnId !== turnId) return;
      const { line, index } = ctx.position;
      route.update(() => ({
        ...current,
        steps: {
          ...current.steps,
          // After a refusal, the fallback ran the call (agent/lib/refusal.ts).
          [`${line}:${index}`]: {
            model: turnRefusal(turnId)?.fallback ?? current.model,
            usage: event.data.usage,
          },
        },
      }));
    },
    async "model.requested"(event, ctx) {
      const turnId = event.scope?.turnId;
      const current = route.get();
      if (!turnId || current?.turnId !== turnId) return;
      let spentUsd = 0;
      for (const { model, usage } of Object.values(current.steps)) {
        const prices = await pricesFor(model);
        if (!prices) return;
        spentUsd += stepCost(usage, prices);
      }
      if (spentUsd < current.costLimitUsd) return;
      logLine("warn", "review.cost_limit", {
        sessionId: ctx.session.id,
        turnId,
        rule: current.rule?.name ?? null,
        costLimitUsd: current.costLimitUsd,
        spentUsd,
      });
      ctx.cancel();
    },
  },
});
