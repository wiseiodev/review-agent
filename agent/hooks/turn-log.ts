import { call } from "eve/events";
import { defineHook, type HookContext, type HookEvent } from "eve/hooks";
import { toolResultFrom } from "eve/tools";
import {
  logLine,
  type ModelCall,
  newCall,
  newTurn,
  recordTarget,
  turnLog as state,
  trigger,
} from "../lib/log";
import { turnRefusal } from "../lib/refusal";
import checkoutPr from "../tools/checkout_pr";

const ids = (ctx: HookContext, turnId: string | null) => ({
  sessionId: ctx.session.id,
  turnId,
  conversation: ctx.channel.continuationToken ?? null,
});

function endTurn(
  ctx: HookContext,
  turnId: string,
  outcome: HookEvent<"turn.settled">["data"]["outcome"],
  failureCode?: string,
) {
  const { turn } = state.get();
  const calls = Object.values(turn.calls);
  const total = (key: "inputTokens" | "outputTokens" | "cacheReadTokens") =>
    calls.reduce((sum, c) => sum + c[key], 0);
  const refused = turnRefusal(turnId);
  logLine(
    outcome === "failed" ? "error" : outcome === "completed" ? "info" : "warn",
    "turn.ended",
    {
      ...ids(ctx, turnId),
      channel: ctx.channel.kind ?? null,
      triggers: turn.triggers,
      repository: turn.repository,
      pullRequest: turn.pullRequest,
      headSha: turn.headSha,
      // After a refusal, the fallback that ran the rest of the turn.
      model: refused?.fallback ?? turn.model,
      refusedModel: refused?.model ?? null,
      modelCalls: calls.length,
      failedModelCalls: calls.filter((c) => c.failed).length,
      inputTokens: total("inputTokens"),
      outputTokens: total("outputTokens"),
      cacheReadTokens: total("cacheReadTokens"),
      generations: calls.filter((c) => c.generationId).length,
      outcome,
      failureCode: failureCode ?? null,
    },
  );
}

// Adds what an event shows about one model call of the turn.
const updateCall = (runId: string, change: Partial<ModelCall>) =>
  state.update((s) => ({
    ...s,
    turn: {
      ...s.turn,
      calls: {
        ...s.turn.calls,
        [runId]: { ...(s.turn.calls[runId] ?? newCall()), ...change },
      },
    },
  }));

// Logs one JSON line per turn, and a line for each question or approval that
// Eve opens, its outcome, and each failed model call, keyed by session and
// turn. The cost stays in the review record.
export default defineHook({
  events: {
    "turn.started"() {
      state.update((s) => ({ ...s, turn: newTurn() }));
    },
    "delivery.consumed"(event, ctx) {
      const message = event.data.parts
        .flatMap((part) => (part.kind === "text" ? [part.text] : []))
        .join("\n");
      state.update((s) => ({
        ...s,
        turn: {
          ...s.turn,
          triggers: [...s.turn.triggers, trigger(ctx.channel.kind, message)],
        },
      }));
    },
    "model.started"(event) {
      state.update((s) =>
        s.turn.model
          ? s
          : { ...s, turn: { ...s.turn, model: event.data.modelId } },
      );
    },
    "usage.recorded"(event) {
      const { owner, usage } = event.data;
      if (!event.scope?.turnId || !owner || !("runId" in owner)) return;
      updateCall(owner.runId, {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
      });
    },
    "model.settled"(event, ctx) {
      const turnId = event.scope?.turnId;
      if (!turnId) return;
      const { runId, outcome, generationId, error } = event.data;
      updateCall(runId, { failed: outcome === "failed", generationId });
      if (outcome !== "failed") return;
      logLine("error", "model.failed", {
        ...ids(ctx, turnId),
        runId,
        // The code only. The message is free text from the model provider.
        code: error?.code ?? null,
      });
    },
    // An API review's target comes from a checkout_pr result. A result exists
    // only after a checkout succeeded, so its repository, PR, and head SHA are
    // real, and a wrong model argument never reaches the log.
    "call.settled"(event, ctx) {
      const checkout = toolResultFrom(
        call(ctx.view, event.data.callId),
        checkoutPr,
      );
      if (!checkout) return;
      const { repository, pullRequest, headSha } = checkout.output;
      recordTarget({ repository, pullRequest, headSha });
    },
    // A question or an approval can hold PR content, so the line gives its kind
    // only.
    "interaction.opened"(event, ctx) {
      logLine("warn", "interaction.opened", {
        ...ids(ctx, event.scope?.turnId ?? null),
        interactionId: event.data.interactionId,
        kind: event.data.request.kind,
      });
    },
    "interaction.settled"(event, ctx) {
      logLine("info", "interaction.settled", {
        ...ids(ctx, event.scope?.turnId ?? null),
        interactionId: event.data.interactionId,
        outcome: event.data.outcome,
      });
    },
    "turn.settled": (event, ctx) =>
      endTurn(
        ctx,
        event.data.turnId,
        event.data.outcome,
        event.data.error?.code,
      ),
  },
});
