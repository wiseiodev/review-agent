import {
  type CompactionStrategy,
  textCompaction,
} from "eve/experimental/compaction";

// A text summary keeps the history readable for Bedrock and for the Claude
// fallback. Only OpenAI can read the record of OpenAI's own compaction.
const summarize = textCompaction();

/**
 * Drops a session's history when the channel asks for a compaction, so the
 * next review starts from fresh context (freshTurns in
 * agent/channels/github.ts). It makes no model call. The compaction waits in
 * the session's queue behind a running review, which Eve's clear would cancel.
 * A long review that nears its model's context window gets a summary instead.
 */
export const freshContext: CompactionStrategy = async (ctx) =>
  ctx.requested
    ? [
        {
          role: "user",
          kind: "context.compaction",
          content:
            "Earlier turns of this session were removed. The context below gives what they found.",
        },
      ]
    : summarize(ctx);
