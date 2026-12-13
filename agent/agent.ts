import { gateway } from "ai";
import { defineAgent, defineDynamic } from "eve";
import { freshContext } from "./lib/fresh-context";
import { CLAUDE, TERRA } from "./lib/models";
import { fallBackOnRefusal, turnRefusal } from "./lib/refusal";
import { modelSelection, routeReview } from "./lib/route";

// Each review is one turn, so each turn chooses its reviewer from the PR's
// author and changed paths (agent/lib/route.ts). Eve asks before each model
// call, and the turn keeps its route unless its messages name a new head.
export default defineAgent({
  model: defineDynamic(async (ctx) => {
    const turnId = ctx.turn?.id ?? "";
    const routed = await routeReview(turnId, {
      session: ctx.session,
      channel: ctx.channel,
      messages: await ctx.messages(),
    });
    const claude = modelSelection(
      CLAUDE,
      routed.reasoning,
      routed.modelOptions.providerOptions.gateway.tags,
    );
    // A new head that reroutes a refused turn stays on Claude too.
    if (turnRefusal(turnId)) return claude;
    if (routed.model !== TERRA) return routed;
    return {
      ...routed,
      model: fallBackOnRefusal({
        turnId,
        model: gateway(TERRA),
        fallback: gateway(CLAUDE),
        fallbackOptions: claude.modelOptions.providerOptions,
      }),
    };
  }),
  // A GitHub PR keeps one session for all its reviews, so a session limit is
  // a limit per PR, and its pause posts a timeline comment that asks for
  // approval. Each review's rule caps its cost instead
  // (agent/hooks/cost-limit.ts).
  limits: { sessionUsage: false },
  experimental: { compaction: freshContext },
});
