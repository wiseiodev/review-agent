import { defineTool } from "eve/tools";
import { z } from "zod";

// Resolves the finding thread that a thread-reply turn answers. The tool only
// records the decision: agent/channels/github.ts resolves the thread from the
// channel's state, and only a thread that the agent opened, so the model never
// names a thread and cannot resolve another one.
export default defineTool({
  description:
    "Resolve the review thread that this turn answers, after the reply shows that the finding is wrong. Call it only in a thread-reply turn, before your answer.",
  inputSchema: z.object({
    reason: z
      .string()
      .describe(
        "Why the reply shows that the finding is wrong, in one sentence.",
      ),
  }),
  label: { start: () => "Resolve the finding thread" },
  execute: ({ reason }) => ({ resolve: true, reason }),
});
